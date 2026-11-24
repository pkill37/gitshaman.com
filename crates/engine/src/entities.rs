use crate::{
    model::{Call, Document},
    retrieval::Query,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Default, Serialize, Deserialize)]
pub struct Catalog {
    pub documents: Vec<Document>,
    pub calls: Vec<Call>,
}

/// Symbol identities and resolved endpoints are authoritative. Names never create edges.
pub fn select(request: &Query, documents: &[Document], calls: &[Call], total: usize) -> Value {
    let limit = if request.limit == 0 {
        80
    } else {
        request.limit.clamp(1, 120)
    };
    let query = request.query.to_lowercase();
    let overview = request.query == "*";
    let docs: BTreeMap<_, _> = documents
        .iter()
        .filter(|doc| {
            doc.kind != "text"
                && doc.parent_id.is_none()
                && request.scope.as_ref().is_none_or(|scope| {
                    doc.path == *scope || doc.path.starts_with(&format!("{scope}/"))
                })
        })
        .map(|doc| (doc.id.as_str(), doc))
        .collect();
    let mut seeds: Vec<_> = documents
        .iter()
        .filter(|doc| {
            docs.contains_key(doc.id.as_str())
                && (overview
                    || doc.id == request.query
                    || query.split_whitespace().all(|word| {
                        format!(
                            "{} {} {} {}",
                            doc.name, doc.qualified_name, doc.path, doc.kind
                        )
                        .to_lowercase()
                        .contains(word)
                    }))
        })
        .collect();
    if !overview {
        seeds.sort_by_key(|doc| {
            (
                doc.name.to_lowercase() != query,
                doc.path.clone(),
                doc.start_line,
                doc.id.clone(),
            )
        });
    }
    let mut complete = seeds.len() <= limit;
    let mut selected: BTreeSet<_> = seeds
        .iter()
        .take(limit)
        .map(|doc| doc.id.as_str())
        .collect();
    for _ in 0..2 {
        let before = selected.clone();
        for call in calls {
            let Some(target) = call.target.as_deref() else {
                continue;
            };
            if before.contains(call.source.as_str()) || before.contains(target) {
                for id in [call.source.as_str(), target] {
                    if !docs.contains_key(id) || selected.contains(id) {
                        continue;
                    }
                    if selected.len() < limit {
                        selected.insert(id);
                    } else {
                        complete = false;
                    }
                }
            }
        }
    }
    let edges: Vec<_> = calls
        .iter()
        .filter(|call| {
            selected.contains(call.source.as_str())
                && call
                    .target
                    .as_ref()
                    .is_some_and(|target| selected.contains(target.as_str()))
        })
        .collect();
    complete &= edges.len() <= 400;
    let nodes: Vec<_> = docs
        .iter()
        .filter(|(id, _)| selected.contains(*id))
        .map(|(_, doc)| *doc)
        .collect();
    if overview {
        complete &= total <= nodes.len();
    }
    json!({"definitions":nodes,"relatedDocuments":nodes,"calls":edges.into_iter().take(400).collect::<Vec<_>>(),"results":[],"context":"","tokens":0,"tokenizer":"cl100k_base","unresolvedCalls":calls.iter().filter(|call| call.target.is_none()).count(),"totalEntities":total,"complete":complete})
}
