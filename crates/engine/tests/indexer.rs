#![cfg(feature = "native")]

use gitshaman_engine::{
    index::{build, BuildRequest, InputFile, Reader},
    model::{hash, Manifest, EXTRACTOR},
    retrieval::Query,
};
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
};

static NEXT: AtomicUsize = AtomicUsize::new(0);
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!(
            "gitshaman-index-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(root.join("source")).unwrap();
        Self(root)
    }
    fn write(&self, name: &str, content: impl AsRef<[u8]>) {
        fs::write(self.0.join("source").join(name), content).unwrap();
    }
    fn request(&self, output: &str, names: &[&str]) -> BuildRequest {
        BuildRequest {
            root: self.0.join("source"),
            output: self.0.join(output),
            cache: self.0.join("cache"),
            signature: "test-snapshot".into(),
            force: false,
            workers: 2,
            files: names
                .iter()
                .map(|name| InputFile {
                    path: (*name).into(),
                    hash: hash(&fs::read(self.0.join("source").join(name)).unwrap()),
                })
                .collect(),
        }
    }
    fn cache_file(&self, name: &str) -> PathBuf {
        let digest = hash(&fs::read(self.0.join("source").join(name)).unwrap());
        self.0
            .join("cache")
            .join(hash(format!("{EXTRACTOR}\0{name}\0{digest}").as_bytes()))
    }
    fn query(&self, output: &str, name: &str) -> serde_json::Value {
        Reader::open(&self.0.join(output))
            .unwrap()
            .query(Query {
                query: name.into(),
                mode: "definition".into(),
                ..Query::default()
            })
            .unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn artifacts(manifest: &Manifest) -> serde_json::Value {
    serde_json::json!({
        "documents": manifest.documents, "postings": manifest.postings,
        "graph": manifest.graph, "entities": manifest.entities,
        "languages": manifest.languages, "documentCount": manifest.document_count,
        "averageLength": manifest.average_length,
    })
}

#[test]
fn parallel_and_serial_builds_have_identical_verified_artifacts() {
    let fixture = Fixture::new();
    fixture.write("a.ts", "export function alpha() { return 1; }\n");
    fixture.write(
        "b.ts",
        "import { alpha } from './a';\nexport function beta() { return alpha(); }\n",
    );
    fixture.write("c.rs", "pub fn gamma() -> i32 { 3 }\n");
    let mut serial = fixture.request("serial", &["a.ts", "b.ts", "c.rs"]);
    serial.workers = 1;
    let serial = build(serial).unwrap();
    let mut parallel = fixture.request("parallel", &["c.rs", "b.ts", "a.ts"]);
    parallel.workers = 16;
    parallel.force = true;
    let parallel = build(parallel).unwrap();
    assert_eq!(serial.stats.parsed_files, 3);
    assert_eq!(serial.stats.edge_count, 1);
    assert_eq!(artifacts(&serial), artifacts(&parallel));
    for reference in serial
        .documents
        .values()
        .chain(serial.postings.values())
        .chain(serial.graph.values())
        .chain(serial.entities.iter())
    {
        let bytes = fs::read(fixture.0.join("serial/blocks").join(&reference.hash)).unwrap();
        assert_eq!(bytes.len(), reference.size);
        assert_eq!(hash(&bytes), reference.hash);
    }
}

#[test]
fn cache_reuse_edits_deletions_and_renames_match_a_fresh_build() {
    let fixture = Fixture::new();
    fixture.write("a.ts", "export function old_symbol() { return 1; }");
    fixture.write("b.rs", "pub fn retained() -> i32 { 2 }");
    fixture.write(
        "deleted.ts",
        "export function deleted_symbol() { return 0; }",
    );
    build(fixture.request("first", &["a.ts", "b.rs", "deleted.ts"])).unwrap();
    let warm = build(fixture.request("warm", &["a.ts", "b.rs", "deleted.ts"])).unwrap();
    assert_eq!((warm.stats.parsed_files, warm.stats.reused_files), (0, 3));
    fixture.write("a.ts", "export function new_symbol() { return 4; }");
    fs::rename(
        fixture.0.join("source/b.rs"),
        fixture.0.join("source/renamed.rs"),
    )
    .unwrap();
    fs::remove_file(fixture.0.join("source/deleted.ts")).unwrap();
    let incremental = build(fixture.request("incremental", &["a.ts", "renamed.rs"])).unwrap();
    assert_eq!(
        (
            incremental.stats.parsed_files,
            incremental.stats.reused_files
        ),
        (2, 0)
    );
    let mut fresh = fixture.request("fresh", &["a.ts", "renamed.rs"]);
    fresh.force = true;
    assert_eq!(artifacts(&incremental), artifacts(&build(fresh).unwrap()));
    assert!(fixture.query("incremental", "old_symbol")["definitions"]
        .as_array()
        .unwrap()
        .is_empty());
    assert!(
        fixture.query("incremental", "deleted_symbol")["definitions"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        fixture.query("incremental", "retained")["definitions"][0]["path"],
        "renamed.rs"
    );
    assert_eq!(
        fixture.query("first", "old_symbol")["definitions"][0]["path"],
        "a.ts"
    );
}

#[test]
fn malformed_and_mismatched_cache_entries_are_reparsed() {
    let fixture = Fixture::new();
    fixture.write("a.ts", "export function alpha() { return 1; }");
    let original = build(fixture.request("original", &["a.ts"])).unwrap();
    let cache = fixture.cache_file("a.ts");
    let record: serde_json::Value = serde_json::from_slice(&fs::read(&cache).unwrap()).unwrap();
    let mut wrong_path = record.clone();
    wrong_path["path"] = "other.ts".into();
    let mut wrong_hash = record;
    wrong_hash["hash"] = "stale".into();
    for (index, bytes) in [
        b"{".to_vec(),
        serde_json::to_vec(&wrong_path).unwrap(),
        serde_json::to_vec(&wrong_hash).unwrap(),
    ]
    .into_iter()
    .enumerate()
    {
        fs::write(&cache, bytes).unwrap();
        let rebuilt = build(fixture.request(&format!("recovered-{index}"), &["a.ts"])).unwrap();
        assert_eq!(
            (rebuilt.stats.parsed_files, rebuilt.stats.reused_files),
            (1, 0)
        );
        assert_eq!(artifacts(&original), artifacts(&rebuilt));
    }
}

#[test]
fn cached_sources_still_require_matching_current_bytes() {
    let fixture = Fixture::new();
    fixture.write("a.ts", "export const before = 1;");
    build(fixture.request("first", &["a.ts"])).unwrap();
    let stale = fixture.request("stale", &["a.ts"]);
    fixture.write("a.ts", "export const after = 2;");
    assert!(build(stale)
        .unwrap_err()
        .contains("Source changed during analysis"));
    assert!(!fixture.0.join("stale/manifest.json").exists());
}

#[test]
fn unsafe_paths_fail_without_publishing_a_manifest() {
    let fixture = Fixture::new();
    for (index, path) in [
        "",
        "../escape.ts",
        "/absolute.ts",
        "a/../../b.ts",
        "a\\b.ts",
        "nul\0.ts",
    ]
    .into_iter()
    .enumerate()
    {
        let output = format!("unsafe-{index}");
        let mut input = fixture.request(&output, &[]);
        input.files.push(InputFile {
            path: path.into(),
            hash: hash(b""),
        });
        assert!(
            build(input).unwrap_err().contains("Unsafe source path"),
            "{path:?}"
        );
        assert!(!fixture.0.join(output).join("manifest.json").exists());
    }
}

#[cfg(unix)]
#[test]
fn symlinks_cannot_escape_the_source_root() {
    let fixture = Fixture::new();
    fs::write(fixture.0.join("outside.ts"), "export const secret = 1;").unwrap();
    std::os::unix::fs::symlink(
        fixture.0.join("outside.ts"),
        fixture.0.join("source/link.ts"),
    )
    .unwrap();
    assert!(build(fixture.request("escape", &["link.ts"]))
        .unwrap_err()
        .contains("Source escapes snapshot"));
}

#[test]
fn empty_indexes_and_invalid_utf8_are_readable() {
    let fixture = Fixture::new();
    let empty = build(fixture.request("empty", &[])).unwrap();
    assert_eq!(empty.document_count, 0);
    assert_eq!(empty.average_length, 0.0);
    assert_eq!(empty.stats.file_count, 0);
    assert!(fixture.query("empty", "missing")["definitions"]
        .as_array()
        .unwrap()
        .is_empty());
    fixture.write(
        "invalid.ts",
        b"// invalid \xff\nexport function valid() { return 1; }",
    );
    let manifest = build(fixture.request("utf8", &["invalid.ts"])).unwrap();
    assert_eq!(manifest.stats.diagnostic_files, 1);
    assert_eq!(
        fixture.query("utf8", "valid")["definitions"][0]["name"],
        "valid"
    );
    let warm = build(fixture.request("utf8-warm", &["invalid.ts"])).unwrap();
    assert_eq!(warm.stats.reused_files, 1);
    assert_eq!(warm.stats.diagnostic_files, 1);
}

#[test]
fn reader_rejects_incompatible_manifests_and_tampered_blocks() {
    let fixture = Fixture::new();
    fixture.write("a.ts", "export function alpha() { return 1; }");
    let manifest = build(fixture.request("index", &["a.ts"])).unwrap();
    let directory = fixture.0.join("index");
    for field in ["version", "extractor"] {
        let mut incompatible = serde_json::to_value(&manifest).unwrap();
        incompatible[field] = if field == "version" {
            999.into()
        } else {
            "obsolete".into()
        };
        fs::write(
            directory.join("manifest.json"),
            serde_json::to_vec(&incompatible).unwrap(),
        )
        .unwrap();
        assert!(Reader::open(&directory)
            .err()
            .unwrap()
            .contains("Incompatible structural index"));
    }
    fs::write(
        directory.join("manifest.json"),
        serde_json::to_vec(&manifest).unwrap(),
    )
    .unwrap();
    let reference = manifest.entities.as_ref().unwrap();
    let file = directory.join("blocks").join(&reference.hash);
    let mut bytes = fs::read(&file).unwrap();
    bytes[0] ^= 1;
    fs::write(file, bytes).unwrap();
    let error = Reader::open(&directory)
        .unwrap()
        .query(Query {
            query: "*".into(),
            mode: "entities".into(),
            ..Query::default()
        })
        .unwrap_err();
    assert!(error.contains("checksum mismatch"));
}
