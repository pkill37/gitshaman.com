use crate::{
    blocks::{terms, Postings},
    model::{Call, Document},
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

#[derive(Default, Debug, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Query {
    pub query: String,
    pub anchors: Vec<String>,
    pub known_symbols: Vec<String>,
    pub max_tokens: usize,
    pub limit: usize,
    pub scope: Option<String>,
    pub mode: String,
    pub vector: Option<Vec<f32>>,
    pub vector_index: Option<String>,
    pub source_path: Option<String>,
    pub line: Option<usize>,
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RankInput {
    pub request: Query,
    pub documents: Vec<Document>,
    pub postings: Postings,
    pub edges: Vec<Call>,
    pub document_count: usize,
    pub average_length: f64,
    #[serde(default)]
    pub vector_scores: BTreeMap<String, f64>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub id: String,
    pub path: String,
    pub name: String,
    pub start_line: usize,
    pub end_line: usize,
    pub snippet: String,
    pub score: f64,
    pub evidence: Vec<String>,
}
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ranked {
    pub results: Vec<Hit>,
    pub context: String,
    pub tokens: usize,
    pub tokenizer: &'static str,
    pub unresolved_calls: usize,
}
pub fn token_count(text: &str) -> usize {
    static ENCODER: OnceLock<tiktoken_rs::CoreBPE> = OnceLock::new();
    ENCODER
        .get_or_init(|| tiktoken_rs::cl100k_base().expect("Bundled tokenizer"))
        .encode_with_special_tokens(text)
        .len()
}
pub fn query_terms(query: &Query) -> Vec<String> {
    let stop = [
        "the", "a", "an", "is", "are", "what", "where", "how", "does", "do", "who", "which",
        "this", "that", "for", "to", "in", "of", "and",
    ];
    let mut words: BTreeSet<String> = terms(&query.query)
        .into_iter()
        .filter(|word| !stop.contains(&word.as_str()))
        .collect();
    for anchor in &query.anchors {
        words.extend(terms(anchor));
    }
    words.into_iter().take(32).collect()
}
fn sorted(scores: &BTreeMap<String, f64>) -> Vec<(String, f64)> {
    let mut values: Vec<_> = scores
        .iter()
        .map(|(id, value)| (id.clone(), *value))
        .collect();
    values.sort_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    values
}
type CandidateScores = (
    BTreeMap<String, f64>,
    BTreeMap<String, Vec<String>>,
    BTreeMap<String, f64>,
);
fn score_candidates(input: &RankInput) -> CandidateScores {
    let request = &input.request;
    let docs: BTreeMap<_, _> = input
        .documents
        .iter()
        .filter(|doc| {
            request.scope.as_ref().is_none_or(|scope| {
                doc.path == *scope
                    || doc
                        .path
                        .starts_with(&format!("{}/", scope.trim_end_matches('/')))
            })
        })
        .map(|doc| (doc.id.clone(), doc))
        .collect();
    let mut lexical = BTreeMap::<String, f64>::new();
    let mut coverage = BTreeMap::<String, usize>::new();
    let words = query_terms(request);
    for term in &words {
        let Some(postings) = input.postings.get(term) else {
            continue;
        };
        let n = input.document_count.max(1) as f64;
        let df = postings.len().min(input.document_count) as f64;
        let idf = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
        for (id, frequency) in postings {
            let Some(doc) = docs.get(id) else {
                continue;
            };
            *coverage.entry(id.clone()).or_default() += 1;
            let tf = *frequency as f64;
            let normalization =
                1.2 * (0.25 + 0.75 * doc.length as f64 / input.average_length.max(1.0));
            *lexical.entry(id.clone()).or_default() += idf * tf * 2.2 / (tf + normalization);
        }
    }
    for (id, score) in &mut lexical {
        let doc = docs[id];
        let name_terms = terms(&doc.name);
        let name_matches = words
            .iter()
            .filter(|word| name_terms.contains(word))
            .count();
        // Prefer coverage across query terms and identifiers over repeated generic terms.
        *score = (*score + 2.0 * name_matches as f64) * coverage[id] as f64;
        if doc.kind == "text" {
            *score *= 0.5;
        }
    }
    let mut exact = BTreeMap::new();
    for (id, doc) in &docs {
        if doc.id == request.query
            || doc.name == request.query
            || doc.qualified_name == request.query
            || doc.path == request.query
            || request.anchors.iter().any(|anchor| {
                anchor == &doc.name
                    || anchor == id
                    || anchor == &doc.qualified_name
                    || anchor == &doc.path
            })
        {
            exact.insert(id.clone(), 1.0);
        }
    }
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    let mut evidence: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for (label, values) in [
        ("identifier/BM25", &lexical),
        ("exact symbol/path", &exact),
        ("embedding similarity", &input.vector_scores),
    ] {
        for (position, (id, _)) in sorted(values).into_iter().enumerate() {
            if !docs.contains_key(&id) {
                continue;
            }
            *scores.entry(id.clone()).or_default() += 1.0 / (60.0 + position as f64);
            evidence.entry(id).or_default().push(label.into());
        }
    }
    let mut frontier: BTreeSet<String> = exact
        .keys()
        .cloned()
        .chain(sorted(&scores).into_iter().take(8).map(|entry| entry.0))
        .collect();
    for depth in 0..2 {
        let mut next = BTreeSet::new();
        for edge in &input.edges {
            let Some(target) = &edge.target else {
                continue;
            };
            let neighbor = if frontier.contains(&edge.source) {
                Some(target)
            } else if frontier.contains(target) {
                Some(&edge.source)
            } else {
                None
            };
            if let Some(id) = neighbor.filter(|id| docs.contains_key(*id)) {
                if !scores.contains_key(id) {
                    scores.insert(id.clone(), 0.008 / (depth + 1) as f64);
                }
                evidence
                    .entry(id.clone())
                    .or_default()
                    .push(format!("resolved call at {}:{}", edge.path, edge.line));
                next.insert(id.clone());
            }
        }
        frontier = next;
    }
    (scores, evidence, exact)
}
pub fn candidate_ids(input: &RankInput) -> Vec<String> {
    let (scores, _, exact) = score_candidates(input);
    let mut values = sorted(&scores);
    values.sort_by(|a, b| {
        exact
            .contains_key(&b.0)
            .cmp(&exact.contains_key(&a.0))
            .then_with(|| b.1.total_cmp(&a.1))
            .then_with(|| a.0.cmp(&b.0))
    });
    values.into_iter().take(256).map(|value| value.0).collect()
}
pub fn rank(input: RankInput) -> Ranked {
    let request = &input.request;
    let budget = if request.max_tokens == 0 {
        4096
    } else {
        request.max_tokens.min(65536)
    };
    let limit = if request.limit == 0 {
        20
    } else {
        request.limit.min(100)
    };
    let docs: BTreeMap<_, _> = input
        .documents
        .iter()
        .filter(|doc| {
            request.scope.as_ref().is_none_or(|scope| {
                doc.path == *scope
                    || doc
                        .path
                        .starts_with(&format!("{}/", scope.trim_end_matches('/')))
            })
        })
        .map(|doc| (doc.id.clone(), doc))
        .collect();
    let (scores, mut evidence, exact) = score_candidates(&input);
    let mut candidates = sorted(&scores);
    // Exact navigation always precedes approximate recall. Within each group use MMR.
    let novelty_terms: BTreeMap<_, BTreeSet<_>> = docs
        .iter()
        .map(|(id, doc)| {
            (
                (*id).clone(),
                terms(&format!("{} {}", doc.name, doc.signature))
                    .into_iter()
                    .collect(),
            )
        })
        .collect();
    let mut selected_terms = BTreeSet::new();
    let mut selected_ids = BTreeSet::new();
    let mut context = String::new();
    let mut hits = Vec::new();
    let mut used = 0;
    while !candidates.is_empty() && hits.len() < limit {
        // A citation plus nonempty source needs room; avoid repeatedly testing an exhausted budget.
        if budget.saturating_sub(used) < 12
            || (!hits.is_empty() && budget.saturating_sub(used) < 32)
        {
            break;
        }
        let choose = candidates
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| {
                let value = |entry: &(String, f64)| {
                    let doc = docs[&entry.0];
                    let words = &novelty_terms[&entry.0];
                    let overlap = words.intersection(&selected_terms).count() as f64
                        / words.len().max(1) as f64;
                    let known = request
                        .known_symbols
                        .iter()
                        .any(|name| name == &doc.name || name == &doc.id);
                    entry.1 * (1.0 - 0.4 * overlap) * if known { 0.3 } else { 1.0 }
                        + if exact.contains_key(&entry.0) {
                            1.0
                        } else {
                            0.0
                        }
                };
                value(a).total_cmp(&value(b)).then_with(|| b.0.cmp(&a.0))
            })
            .map(|entry| entry.0)
            .unwrap();
        let (id, score) = candidates.remove(choose);
        let doc = docs[&id];
        if (selected_ids.contains(&doc.content_hash) && !exact.contains_key(&id))
            || doc.content.is_empty()
        {
            continue;
        }
        let header = format!(
            "\n[{}:{}-{}] {}\n",
            doc.path, doc.start_line, doc.end_line, doc.qualified_name
        );
        if !hits.is_empty() && token_count(&header) + 4 > budget.saturating_sub(used) {
            continue;
        }
        let full = format!("{}{}{}", context, header, doc.content);
        let (snippet, end_line) = if token_count(&full) <= budget {
            (doc.content.clone(), doc.end_line)
        } else {
            let mut boundaries = vec![0];
            let mut offset = 0;
            for line in doc.content.split_inclusive('\n') {
                offset += line.len();
                boundaries.push(offset);
            }
            let mut low = 0;
            let mut high = boundaries.len();
            while low + 1 < high {
                let middle = (low + high) / 2;
                let candidate = format!(
                    "{}{}{}",
                    context,
                    header,
                    &doc.content[..boundaries[middle]]
                );
                if token_count(&candidate) <= budget {
                    low = middle;
                } else {
                    high = middle;
                }
            }
            let snippet = doc.content[..boundaries[low]].to_owned();
            if snippet.trim().is_empty() {
                continue;
            }
            let end = doc.start_line + snippet.lines().count().saturating_sub(1);
            (snippet, end)
        };
        let actual_header = format!(
            "\n[{}:{}-{}] {}\n",
            doc.path, doc.start_line, end_line, doc.qualified_name
        );
        if token_count(&format!("{}{}{}", context, actual_header, snippet)) > budget {
            continue;
        }
        context.push_str(&actual_header);
        context.push_str(&snippet);
        used = token_count(&context);
        selected_terms.extend(novelty_terms[&id].iter().cloned());
        selected_ids.insert(doc.content_hash.clone());
        hits.push(Hit {
            id: id.clone(),
            path: doc.path.clone(),
            name: doc.qualified_name.clone(),
            start_line: doc.start_line,
            end_line,
            snippet,
            score,
            evidence: evidence.remove(&id).unwrap_or_default(),
        });
    }
    Ranked {
        tokens: token_count(&context),
        context,
        results: hits,
        tokenizer: "cl100k_base",
        unresolved_calls: input
            .edges
            .iter()
            .filter(|edge| edge.target.is_none())
            .count(),
    }
}
