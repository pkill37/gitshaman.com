use crate::{
    blocks::{bucket, decode_postings, encode_postings, terms, Postings},
    model::*,
    parser,
    retrieval::{self, Query, RankInput},
};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        mpsc::sync_channel,
    },
    time::Instant,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildRequest {
    pub root: PathBuf,
    pub output: PathBuf,
    pub cache: PathBuf,
    pub signature: String,
    pub files: Vec<InputFile>,
    #[serde(default)]
    pub force: bool,
    #[serde(default)]
    pub workers: usize,
}
#[derive(Deserialize)]
pub struct InputFile {
    pub path: String,
    pub hash: String,
}
fn safe_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', '\0'])
        && Path::new(path)
            .components()
            .all(|part| matches!(part, std::path::Component::Normal(_)))
}
fn write_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let bytes = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    fs::write(path, bytes).map_err(|error| error.to_string())
}
fn block(output: &Path, bytes: &[u8]) -> Result<BlockRef, String> {
    let key = hash(bytes);
    let target = output.join("blocks").join(&key);
    if !target.exists() {
        fs::write(target, bytes).map_err(|error| error.to_string())?;
    }
    Ok(BlockRef {
        hash: key,
        size: bytes.len(),
    })
}
fn imported_paths(path: &str, language: &str, module: &str) -> Vec<String> {
    let parent = Path::new(path).parent().unwrap_or(Path::new(""));
    let base = if language == "rust" {
        let parts: Vec<_> = module.split("::").collect();
        if parts.len() < 2 {
            return Vec::new();
        }
        let root = path
            .find("src/")
            .map(|index| &path[..index + 4])
            .unwrap_or("");
        if parts[0] == "crate" {
            PathBuf::from(root).join(parts[1..parts.len() - 1].join("/"))
        } else if parts[0] == "self" {
            parent.join(parts[1..parts.len() - 1].join("/"))
        } else {
            return Vec::new();
        }
    } else if module.starts_with('.') || matches!(language, "c" | "cpp") {
        parent.join(module)
    } else {
        return Vec::new();
    };
    let mut components = Vec::<String>::new();
    for component in base.components() {
        match component {
            std::path::Component::Normal(name) => components.push(name.to_string_lossy().into()),
            std::path::Component::ParentDir => {
                if components.pop().is_none() {
                    return Vec::new();
                }
            }
            std::path::Component::CurDir => {}
            _ => return Vec::new(),
        }
    }
    let base = components.join("/");
    let mut paths = vec![base.clone()];
    for extension in ["ts", "tsx", "js", "jsx", "rs", "py", "h", "hpp"] {
        paths.push(format!("{base}.{extension}"));
    }
    for suffix in ["index.ts", "index.tsx", "index.js", "mod.rs", "__init__.py"] {
        paths.push(format!("{base}/{suffix}"));
    }
    paths
}
fn resolve(db: &Connection) -> Result<(), String> {
    let mut select = db
        .prepare("SELECT rowid, Data FROM Calls ORDER BY Path, Byte")
        .map_err(|error| error.to_string())?;
    let calls = select
        .query_map([], |row| {
            Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|error| error.to_string())?;
    let mut local=db.prepare("SELECT Data FROM Documents WHERE Path=? AND Name=? AND Kind!='text' AND Parent IS NULL").map_err(|error|error.to_string())?;
    let mut import_query = db
        .prepare("SELECT Data FROM Imports WHERE Path=?")
        .map_err(|error| error.to_string())?;
    for row in calls {
        let (row_id, data) = row.map_err(|error| error.to_string())?;
        let mut call: Call = serde_json::from_str(&data).map_err(|error| error.to_string())?;
        let shadow:i64=db.query_row("SELECT count(*) FROM Bindings WHERE Path=? AND Name=? AND Byte<=? AND End>? AND (Scope=? OR ? LIKE Scope || '::%')",params![call.path,call.name,call.byte,call.byte,call.scope,call.scope],|row|row.get(0)).map_err(|error|error.to_string())?;
        let direct = call.expression == call.name;
        let receiver = call
            .expression
            .strip_suffix(&format!(".{}", call.name))
            .or_else(|| call.expression.strip_suffix(&format!("->{}", call.name)));
        let explicit = call.expression.contains("::") && !call.expression.contains(['(', '[', '<']);
        let mut matches = Vec::new();
        if shadow == 0 && (direct || explicit || matches!(receiver, Some("self" | "this"))) {
            for candidate in local
                .query_map(params![call.path, call.name], |row| row.get::<_, String>(0))
                .map_err(|error| error.to_string())?
            {
                let doc: Document =
                    serde_json::from_str(&candidate.map_err(|error| error.to_string())?)
                        .map_err(|error| error.to_string())?;
                let scoped = doc.scope.is_empty()
                    || call.scope == doc.scope
                    || call.scope.starts_with(&format!("{}::", doc.scope));
                if (direct && scoped)
                    || (explicit && doc.qualified_name == call.expression)
                    || (matches!(receiver, Some("self" | "this"))
                        && scoped
                        && !doc.scope.is_empty())
                {
                    matches.push(doc);
                }
            }
            let deepest = matches.iter().map(|doc| doc.scope.len()).max().unwrap_or(0);
            matches.retain(|doc| doc.scope.len() == deepest);
            if matches.is_empty() && direct {
                let language: String = db
                    .query_row(
                        "SELECT Language FROM Files WHERE Path=?",
                        [&call.path],
                        |row| row.get(0),
                    )
                    .map_err(|error| error.to_string())?;
                for imported in import_query
                    .query_map([&call.path], |row| row.get::<_, String>(0))
                    .map_err(|error| error.to_string())?
                {
                    let imported: Import =
                        serde_json::from_str(&imported.map_err(|error| error.to_string())?)
                            .map_err(|error| error.to_string())?;
                    if imported.alias != call.name && imported.alias != "*" {
                        continue;
                    }
                    let name = if imported.name == "*" {
                        call.name.as_str()
                    } else {
                        imported.name.as_str()
                    };
                    for path in imported_paths(&call.path, &language, &imported.module) {
                        for candidate in local
                            .query_map(params![path, name], |row| row.get::<_, String>(0))
                            .map_err(|error| error.to_string())?
                        {
                            let doc: Document = serde_json::from_str(
                                &candidate.map_err(|error| error.to_string())?,
                            )
                            .map_err(|error| error.to_string())?;
                            if doc.exported {
                                matches.push(doc);
                            }
                        }
                    }
                }
            }
        }
        matches.sort_by(|a, b| a.id.cmp(&b.id));
        matches.dedup_by(|a, b| a.id == b.id);
        call.candidates = matches.iter().map(|doc| doc.id.clone()).collect();
        if matches.len() == 1 {
            call.target = Some(matches[0].id.clone());
            call.evidence = "syntax: lexical scope or explicit import".into();
        } else {
            call.evidence = if shadow > 0 {
                "unresolved: shadowed identifier"
            } else if matches.len() > 1 {
                "unresolved: ambiguous candidates"
            } else {
                "unresolved: insufficient receiver/import information"
            }
            .into();
        }
        db.prepare_cached("UPDATE Calls SET Target=?,TargetBucket=?,Data=? WHERE rowid=?")
            .map_err(|error| error.to_string())?
            .execute(params![
                call.target,
                call.target.as_ref().map(|target| bucket(target)),
                serde_json::to_string(&call).unwrap(),
                row_id
            ])
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
fn parse_file(
    input: &BuildRequest,
    file: &InputFile,
    index: usize,
) -> Result<(FileRecord, bool), String> {
    if !safe_path(&file.path) {
        return Err(format!("Unsafe source path: {}", file.path));
    }
    let canonical =
        fs::canonicalize(input.root.join(&file.path)).map_err(|error| error.to_string())?;
    if !canonical.starts_with(&input.root) {
        return Err("Source escapes snapshot".into());
    }
    // Validate the supplied hash even on cache hits: source may change after snapshot selection.
    let bytes = fs::read(canonical).map_err(|error| error.to_string())?;
    if hash(&bytes) != file.hash {
        return Err(format!("Source changed during analysis: {}", file.path));
    }
    let key = hash(format!("{EXTRACTOR}\0{}\0{}", file.path, file.hash).as_bytes());
    let cached = input.cache.join(&key);
    if !input.force {
        if let Ok(serialized) = fs::read(&cached) {
            if let Ok(record) = serde_json::from_slice::<FileRecord>(&serialized) {
                if record.hash == file.hash && record.path == file.path {
                    return Ok((record, true));
                }
            }
        }
    }
    let invalid_utf8 = std::str::from_utf8(&bytes).is_err();
    let source = String::from_utf8_lossy(&bytes);
    let mut record = parser::parse(&file.path, &source, &file.hash)?;
    if invalid_utf8 {
        record.diagnostics.push(
            "Invalid UTF-8 was replaced; byte positions may differ from original encoding".into(),
        );
    }
    let temporary = cached.with_extension(format!("{}-{index}.tmp", std::process::id()));
    write_json(&temporary, &record)?;
    fs::rename(temporary, cached).map_err(|error| error.to_string())?;
    Ok((record, false))
}
pub fn build(mut input: BuildRequest) -> Result<Manifest, String> {
    let start = Instant::now();
    input.root = fs::canonicalize(&input.root).map_err(|error| error.to_string())?;
    fs::create_dir_all(input.output.join("blocks")).map_err(|error| error.to_string())?;
    fs::create_dir_all(&input.cache).map_err(|error| error.to_string())?;
    let db =
        Connection::open(input.output.join("build.sqlite")).map_err(|error| error.to_string())?;
    db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA cache_size=-16384;
        CREATE TABLE Files(Path TEXT PRIMARY KEY,Hash TEXT,Language TEXT);
        CREATE TABLE Documents(Id TEXT PRIMARY KEY,Path TEXT,Name TEXT,Kind TEXT,Parent TEXT,Bucket TEXT,Data TEXT); CREATE INDEX Docs_Bucket ON Documents(Bucket);
        CREATE INDEX Docs_Name ON Documents(Path,Name);
        CREATE TABLE Calls(Source TEXT,Target TEXT,Path TEXT,Byte INTEGER,SourceBucket TEXT,TargetBucket TEXT,Data TEXT);CREATE INDEX Calls_SourceBucket ON Calls(SourceBucket);CREATE INDEX Calls_TargetBucket ON Calls(TargetBucket);
        CREATE INDEX Calls_Source ON Calls(Source); CREATE INDEX Calls_Target ON Calls(Target);
        CREATE TABLE Imports(Path TEXT,Data TEXT); CREATE INDEX Imports_Path ON Imports(Path);
        CREATE TABLE Bindings(Path TEXT,Name TEXT,Scope TEXT,Byte INTEGER,End INTEGER); CREATE INDEX Bindings_Name ON Bindings(Path,Name);
        CREATE TABLE Terms(Bucket TEXT,Term TEXT,Id TEXT,Count INTEGER); CREATE INDEX Terms_Bucket ON Terms(Bucket,Term);").map_err(|error|error.to_string())?;
    let workers = if input.workers == 0 {
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(1)
            .min(8)
    } else {
        input.workers.clamp(1, 16)
    };
    let counter = AtomicUsize::new(0);
    let (tx, rx) = sync_channel(workers * 2);
    let mut stats = IndexStats::default();
    let mut languages = BTreeSet::new();
    let mut length = 0usize;
    db.execute_batch("BEGIN")
        .map_err(|error| error.to_string())?;
    std::thread::scope(|scope| -> Result<(), String> {
        for _ in 0..workers {
            let tx = tx.clone();
            let input = &input;
            let counter = &counter;
            scope.spawn(move || loop {
                let index = counter.fetch_add(1, Ordering::Relaxed);
                let Some(file) = input.files.get(index) else {
                    break;
                };
                if tx.send(parse_file(input, file, index)).is_err() {
                    break;
                }
            });
        }
        drop(tx);
        for result in rx {
            let (record, reused) = result?;
            stats.file_count += 1;
            if !record.diagnostics.is_empty() {
                stats.diagnostic_files += 1;
            }
            if reused {
                stats.reused_files += 1
            } else {
                stats.parsed_files += 1
            }
            languages.insert(record.language.clone());
            db.execute(
                "INSERT INTO Files VALUES(?,?,?)",
                params![record.path, record.hash, record.language],
            )
            .map_err(|error| error.to_string())?;
            for mut doc in record.documents {
                let mut counts = BTreeMap::<String, u32>::new();
                for term in terms(&format!(
                    "{} {} {} {}",
                    doc.name, doc.signature, doc.path, doc.content
                )) {
                    *counts.entry(term).or_default() += 1;
                }
                for (term, count) in counts {
                    db.prepare_cached("INSERT INTO Terms VALUES(?,?,?,?)")
                        .map_err(|error| error.to_string())?
                        .execute(params![bucket(&term), term, doc.id, count])
                        .map_err(|error| error.to_string())?;
                }
                block(&input.output, doc.content.as_bytes())?;
                doc.content.clear();
                length += doc.length;
                db.execute(
                    "INSERT OR IGNORE INTO Documents VALUES(?,?,?,?,?,?,?)",
                    params![
                        doc.id,
                        doc.path,
                        doc.name,
                        doc.kind,
                        doc.parent_id,
                        bucket(&doc.id),
                        serde_json::to_string(&doc).unwrap()
                    ],
                )
                .map_err(|error| error.to_string())?;
            }
            for call in record.calls {
                db.execute(
                    "INSERT INTO Calls VALUES(?,NULL,?,?,?,NULL,?)",
                    params![
                        call.source,
                        call.path,
                        call.byte,
                        bucket(&call.source),
                        serde_json::to_string(&call).unwrap()
                    ],
                )
                .map_err(|error| error.to_string())?;
            }
            for import in record.imports {
                db.execute(
                    "INSERT INTO Imports VALUES(?,?)",
                    params![record.path, serde_json::to_string(&import).unwrap()],
                )
                .map_err(|error| error.to_string())?;
            }
            for binding in record.bindings {
                db.execute(
                    "INSERT INTO Bindings VALUES(?,?,?,?,?)",
                    params![
                        record.path,
                        binding.name,
                        binding.scope,
                        binding.byte,
                        binding.end
                    ],
                )
                .map_err(|error| error.to_string())?;
            }
        }
        Ok(())
    })?;
    resolve(&db)?;
    db.execute_batch("COMMIT")
        .map_err(|error| error.to_string())?;
    let mut manifest = Manifest {
        version: FORMAT,
        extractor: EXTRACTOR.into(),
        signature: input.signature,
        document_count: db
            .query_row("SELECT count(*) FROM Documents", [], |row| row.get(0))
            .unwrap(),
        average_length: 0.0,
        languages: languages.into_iter().collect(),
        postings: BTreeMap::new(),
        documents: BTreeMap::new(),
        graph: BTreeMap::new(),
        entities: None,
        stats: stats.clone(),
    };
    manifest.average_length = length as f64 / manifest.document_count.max(1) as f64;
    for partition in 0..256 {
        let partition = format!("{partition:02x}");
        let mut postings = Postings::new();
        let mut query = db
            .prepare("SELECT Term,Id,Count FROM Terms WHERE Bucket=? ORDER BY Term,Id")
            .unwrap();
        for row in query
            .query_map([&partition], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, u32>(2)?,
                ))
            })
            .unwrap()
        {
            let (term, id, count) = row.map_err(|error| error.to_string())?;
            postings.entry(term).or_default().push((id, count));
        }
        if !postings.is_empty() {
            manifest.postings.insert(
                partition,
                block(&input.output, &encode_postings(&postings))?,
            );
        }
    }
    // SQLite orders exported records; worker completion order cannot affect artifact bytes.
    for partition in 0..256 {
        let key = format!("{partition:02x}");
        let mut docs = Vec::<Document>::new();
        let mut query = db
            .prepare("SELECT Data FROM Documents WHERE Bucket=? ORDER BY Id")
            .unwrap();
        for row in query
            .query_map([&key], |row| row.get::<_, String>(0))
            .unwrap()
        {
            docs.push(serde_json::from_str(&row.map_err(|error| error.to_string())?).unwrap());
        }
        if !docs.is_empty() {
            manifest.documents.insert(
                key.clone(),
                block(&input.output, &serde_json::to_vec(&docs).unwrap())?,
            );
        }
        let mut calls = Vec::<Call>::new();
        let mut query=db.prepare("SELECT Data FROM Calls WHERE SourceBucket=? OR TargetBucket=? ORDER BY Path,Byte,Source").unwrap();
        for row in query
            .query_map(params![key, key], |row| row.get::<_, String>(0))
            .unwrap()
        {
            calls.push(serde_json::from_str(&row.map_err(|error| error.to_string())?).unwrap());
        }
        if !calls.is_empty() {
            manifest.graph.insert(
                key,
                block(&input.output, &serde_json::to_vec(&calls).unwrap())?,
            );
        }
    }
    stats.symbol_count = db
        .query_row(
            "SELECT count(*) FROM Documents WHERE Kind!='text' AND Parent IS NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    stats.edge_count = db
        .query_row(
            "SELECT count(*) FROM Calls WHERE Target IS NOT NULL",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let mut catalog = crate::entities::Catalog::default();
    let mut selection = db.prepare("WITH degree AS (SELECT Id,count(*) AS N FROM (SELECT Source AS Id FROM Calls WHERE Target IS NOT NULL UNION ALL SELECT Target AS Id FROM Calls WHERE Target IS NOT NULL) GROUP BY Id) SELECT d.Data FROM Documents d LEFT JOIN degree ON degree.Id=d.Id WHERE d.Kind!='text' AND d.Parent IS NULL ORDER BY coalesce(degree.N,0) DESC,d.Path,d.Name,d.Id LIMIT 80").map_err(|error|error.to_string())?;
    for row in selection
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
    {
        catalog.documents.push(
            serde_json::from_str(&row.map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?,
        );
    }
    db.execute_batch("CREATE TEMP TABLE EntitySeeds(Id TEXT PRIMARY KEY)")
        .map_err(|error| error.to_string())?;
    for doc in &catalog.documents {
        db.execute("INSERT INTO EntitySeeds VALUES(?)", [&doc.id])
            .map_err(|error| error.to_string())?;
    }
    let mut selection = db.prepare("SELECT c.Data FROM Calls c JOIN EntitySeeds s ON s.Id=c.Source JOIN EntitySeeds t ON t.Id=c.Target ORDER BY c.Path,c.Byte").map_err(|error|error.to_string())?;
    for row in selection
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?
    {
        catalog.calls.push(
            serde_json::from_str(&row.map_err(|error| error.to_string())?)
                .map_err(|error| error.to_string())?,
        );
    }
    manifest.entities = Some(block(
        &input.output,
        &serde_json::to_vec(&catalog).map_err(|error| error.to_string())?,
    )?);
    stats.duration_ms = start.elapsed().as_millis();
    manifest.stats = stats;
    write_json(&input.output.join("manifest.json"), &manifest)?;
    db.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")
        .map_err(|error| error.to_string())?;
    Ok(manifest)
}
#[derive(Default)]
pub struct Reader {
    directory: PathBuf,
    manifest: Option<Manifest>,
    cache: BTreeMap<String, Vec<u8>>,
    vectors: Option<(String, std::time::SystemTime, memmap2::Mmap)>,
}
impl Reader {
    pub fn open(directory: &Path) -> Result<Self, String> {
        let manifest: Manifest = serde_json::from_slice(
            &fs::read(directory.join("manifest.json")).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        if manifest.version != FORMAT || manifest.extractor != EXTRACTOR {
            return Err("Incompatible structural index; run analyze".into());
        }
        Ok(Self {
            directory: directory.to_path_buf(),
            manifest: Some(manifest),
            cache: BTreeMap::new(),
            vectors: None,
        })
    }
    fn bytes(&mut self, reference: &BlockRef) -> Result<Vec<u8>, String> {
        if let Some(bytes) = self.cache.get(&reference.hash) {
            return Ok(bytes.clone());
        }
        if reference.hash.len() != 64
            || !reference.hash.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err("Invalid block identity".into());
        }
        let file = fs::File::open(self.directory.join("blocks").join(&reference.hash))
            .map_err(|error| error.to_string())?;
        let mapping = unsafe { memmap2::Mmap::map(&file) }.map_err(|error| error.to_string())?;
        if mapping.len() != reference.size || hash(&mapping) != reference.hash {
            return Err("Index block checksum mismatch".into());
        }
        let bytes = mapping.to_vec();
        let size: usize = self.cache.values().map(Vec::len).sum();
        if size + bytes.len() > 32 * 1024 * 1024 {
            self.cache.clear();
        }
        if bytes.len() <= 8 * 1024 * 1024 {
            self.cache.insert(reference.hash.clone(), bytes.clone());
        }
        Ok(bytes)
    }
    fn documents(&mut self, ids: &BTreeSet<String>) -> Result<Vec<Document>, String> {
        let manifest = self.manifest.as_ref().unwrap().clone();
        let partitions: BTreeSet<_> = ids.iter().map(|id| bucket(id)).collect();
        let mut docs = Vec::new();
        for key in partitions {
            if let Some(reference) = manifest.documents.get(&key) {
                let values: Vec<Document> = serde_json::from_slice(&self.bytes(reference)?)
                    .map_err(|error| error.to_string())?;
                docs.extend(values.into_iter().filter(|doc| ids.contains(&doc.id)));
            }
        }
        Ok(docs)
    }
    pub fn query(&mut self, request: Query) -> Result<Value, String> {
        let start = Instant::now();
        let profile = |stage: &str| {
            if std::env::var_os("GITSHAMAN_PROFILE").is_some() {
                eprintln!("query {stage}: {:?}", start.elapsed());
            }
        };
        let manifest = self.manifest.as_ref().unwrap().clone();
        if request.mode == "entities" && request.query == "*" {
            let mut catalog = crate::entities::Catalog::default();
            if let Some(reference) = &manifest.entities {
                catalog = serde_json::from_slice(&self.bytes(reference)?)
                    .map_err(|error| error.to_string())?;
            } else {
                // Older v2 artifacts have no catalog. Read a bounded seed of metadata only.
                for reference in manifest.documents.values() {
                    let docs: Vec<Document> = serde_json::from_slice(&self.bytes(reference)?)
                        .map_err(|error| error.to_string())?;
                    catalog.documents.extend(
                        docs.into_iter()
                            .filter(|doc| doc.kind != "text" && doc.parent_id.is_none()),
                    );
                    if catalog.documents.len() >= 80 {
                        catalog.documents.truncate(80);
                        break;
                    }
                }
                let ids: BTreeSet<_> = catalog.documents.iter().map(|doc| doc.id.clone()).collect();
                for key in ids.iter().map(|id| bucket(id)).collect::<BTreeSet<_>>() {
                    if let Some(reference) = manifest.graph.get(&key) {
                        let calls: Vec<Call> = serde_json::from_slice(&self.bytes(reference)?)
                            .map_err(|error| error.to_string())?;
                        catalog.calls.extend(calls);
                    }
                }
                catalog
                    .calls
                    .sort_by(|a, b| a.path.cmp(&b.path).then(a.byte.cmp(&b.byte)));
                catalog
                    .calls
                    .dedup_by(|a, b| a.path == b.path && a.byte == b.byte);
            }
            let mut response = crate::entities::select(
                &request,
                &catalog.documents,
                &catalog.calls,
                manifest.stats.symbol_count,
            );
            response["version"] = json!(FORMAT);
            response["snapshot"] = json!(manifest.signature);
            response["durationMs"] = json!(start.elapsed().as_millis());
            return Ok(response);
        }
        let words = retrieval::query_terms(&request);
        let mut postings = Postings::new();
        let partitions: BTreeSet<_> = words.iter().map(|word| bucket(word)).collect();
        for key in partitions {
            if let Some(reference) = manifest.postings.get(&key) {
                postings.extend(
                    decode_postings(&self.bytes(reference)?)?
                        .into_iter()
                        .filter(|(word, _)| words.contains(word)),
                );
            }
        }
        profile("postings");
        let mut vector_scores = BTreeMap::new();
        if let (Some(vector), Some(key)) = (&request.vector, &request.vector_index) {
            if key.len() != 64 || !key.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("Invalid vector identity".into());
            }
            let reference_path = self.directory.join(format!("vectors-{key}.bin"));
            let file = fs::File::open(reference_path).map_err(|error| error.to_string())?;
            let metadata = file.metadata().map_err(|error| error.to_string())?;
            let modified = metadata.modified().map_err(|error| error.to_string())?;
            let cached = self.vectors.as_ref().is_some_and(|(hash, stamp, mapping)| {
                hash == key && *stamp == modified && mapping.len() as u64 == metadata.len()
            });
            if !cached {
                self.vectors = None;
                let bytes =
                    unsafe { memmap2::Mmap::map(&file) }.map_err(|error| error.to_string())?;
                if hash(&bytes) != *key {
                    return Err("Vector checksum mismatch".into());
                }
                self.vectors = Some((key.clone(), modified, bytes));
            }
            vector_scores = crate::vectors::search(&self.vectors.as_ref().unwrap().2, vector, 32)?;
        }
        let mut ids = BTreeSet::new();
        for value in std::iter::once(&request.query).chain(request.anchors.iter()) {
            if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                ids.insert(value.clone());
            }
        }
        ids.extend(vector_scores.keys().cloned());
        let mut complete = true;
        let mut ordered: Vec<_> = postings.values().collect();
        ordered.sort_by_key(|posting| posting.len());
        for values in ordered {
            for (id, _) in values {
                if ids.len() >= 4096 && !ids.contains(id) {
                    complete = false;
                    break;
                }
                ids.insert(id.clone());
            }
        }
        let mut docs = self.documents(&ids)?;
        let mut edges = Vec::<Call>::new();
        let mut visited = BTreeSet::new();
        for _ in 0..2 {
            let partitions: BTreeSet<_> = ids.iter().map(|id| bucket(id)).collect();
            for key in partitions {
                if !visited.insert(key.clone()) {
                    continue;
                }
                if let Some(reference) = manifest.graph.get(&key) {
                    let calls: Vec<Call> = serde_json::from_slice(&self.bytes(reference)?)
                        .map_err(|error| error.to_string())?;
                    for call in calls {
                        if ids.contains(&call.source)
                            || call
                                .target
                                .as_ref()
                                .is_some_and(|target| ids.contains(target))
                        {
                            if let Some(target) = &call.target {
                                if ids.len() < 4096 {
                                    ids.insert(target.clone());
                                    ids.insert(call.source.clone());
                                } else {
                                    complete = false;
                                }
                            }
                            edges.push(call);
                        }
                    }
                }
            }
        }
        docs = self.documents(&ids)?.into_iter().chain(docs).collect();
        docs.sort_by(|a, b| a.id.cmp(&b.id));
        docs.dedup_by(|a, b| a.id == b.id);
        edges.sort_by(|a, b| a.path.cmp(&b.path).then(a.byte.cmp(&b.byte)));
        edges.dedup_by(|a, b| a.path == b.path && a.byte == b.byte);
        profile("metadata and graph");
        if request.mode == "entities" {
            let mut response =
                crate::entities::select(&request, &docs, &edges, manifest.stats.symbol_count);
            response["complete"] =
                json!(complete && response["complete"].as_bool().unwrap_or(false));
            response["version"] = json!(FORMAT);
            response["snapshot"] = json!(manifest.signature);
            response["durationMs"] = json!(start.elapsed().as_millis());
            return Ok(response);
        }
        let mode = request.mode.clone();
        if ["definition", "callers", "callees", "references"].contains(&mode.as_str()) {
            let mut exact: BTreeSet<_> = docs
                .iter()
                .filter(|doc| {
                    doc.kind != "text"
                        && doc.parent_id.is_none()
                        && (doc.name == request.query
                            || doc.qualified_name == request.query
                            || doc.id == request.query
                            || doc.path == request.query)
                })
                .map(|doc| doc.id.clone())
                .collect();
            if let Some(path) = &request.source_path {
                let targets: BTreeSet<_> = edges
                    .iter()
                    .filter(|edge| {
                        edge.path == *path
                            && edge.name == request.query
                            && request.line.is_none_or(|line| line == edge.line)
                    })
                    .filter_map(|edge| edge.target.clone())
                    .collect();
                if targets.len() == 1 {
                    exact = targets;
                } else {
                    let local: BTreeSet<_> = docs
                        .iter()
                        .filter(|doc| doc.path == *path && exact.contains(&doc.id))
                        .map(|doc| doc.id.clone())
                        .collect();
                    if local.len() == 1 {
                        exact = local;
                    } else if exact.len() > 1 {
                        exact.clear();
                    }
                }
            }
            let calls: Vec<_> = edges
                .iter()
                .filter(|edge| {
                    if mode == "callees" {
                        exact.contains(&edge.source)
                    } else {
                        edge.target
                            .as_ref()
                            .is_some_and(|target| exact.contains(target))
                    }
                })
                .cloned()
                .collect();
            return Ok(
                json!({"version":FORMAT,"snapshot":manifest.signature,"complete":complete,"definitions":docs.iter().filter(|doc|exact.contains(&doc.id)).collect::<Vec<_>>(),"calls":calls,"relatedDocuments":docs,"results":[],"context":"","tokens":0,"tokenizer":"cl100k_base","unresolvedCalls":edges.iter().filter(|edge|edge.target.is_none()).count(),"durationMs":start.elapsed().as_millis()}),
            );
        }
        // Source content is loaded only for bounded candidates, never the complete repository.
        let mut rank_input = RankInput {
            request,
            documents: docs,
            postings,
            edges,
            document_count: manifest.document_count,
            average_length: manifest.average_length,
            vector_scores,
        };
        let candidates: BTreeSet<_> = retrieval::candidate_ids(&rank_input).into_iter().collect();
        if rank_input.documents.len() > 256 {
            complete = false;
        }
        rank_input
            .documents
            .retain(|doc| candidates.contains(&doc.id));
        profile("candidates");
        for doc in &mut rank_input.documents {
            let reference = BlockRef {
                hash: doc.content_hash.clone(),
                size: doc.end_byte - doc.start_byte,
            };
            doc.content =
                String::from_utf8(self.bytes(&reference)?).map_err(|error| error.to_string())?;
        }
        profile("source");
        let ranked = retrieval::rank(rank_input);
        profile("rank");
        let mut response = serde_json::to_value(ranked).unwrap();
        response["version"] = json!(FORMAT);
        response["snapshot"] = json!(manifest.signature);
        response["complete"] = json!(complete);
        response["durationMs"] = json!(start.elapsed().as_millis());
        Ok(response)
    }
}
