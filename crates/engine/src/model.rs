use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const FORMAT: u32 = 2;
pub const EXTRACTOR: &str = "tree-sitter-v2.1";
pub fn hash(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(bytes))
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    pub id: String,
    pub path: String,
    pub name: String,
    pub qualified_name: String,
    pub scope: String,
    pub kind: String,
    pub language: String,
    pub start_line: usize,
    pub end_line: usize,
    pub start_byte: usize,
    pub end_byte: usize,
    pub signature: String,
    pub parent_id: Option<String>,
    pub content_hash: String,
    pub length: usize,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub content: String,
    #[serde(default)]
    pub exported: bool,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Call {
    pub source: String,
    pub path: String,
    pub name: String,
    pub expression: String,
    pub line: usize,
    pub byte: usize,
    pub scope: String,
    pub target: Option<String>,
    pub candidates: Vec<String>,
    pub evidence: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Import {
    pub module: String,
    pub name: String,
    pub alias: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Binding {
    pub name: String,
    pub scope: String,
    pub byte: usize,
    pub end: usize,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRecord {
    pub path: String,
    pub hash: String,
    pub language: String,
    pub documents: Vec<Document>,
    pub calls: Vec<Call>,
    pub imports: Vec<Import>,
    pub bindings: Vec<Binding>,
    #[serde(default)]
    pub diagnostics: Vec<String>,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockRef {
    pub hash: String,
    pub size: usize,
}
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct IndexStats {
    pub file_count: usize,
    pub symbol_count: usize,
    pub edge_count: usize,
    pub parsed_files: usize,
    pub reused_files: usize,
    pub diagnostic_files: usize,
    pub duration_ms: u128,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub version: u32,
    pub extractor: String,
    pub signature: String,
    pub document_count: usize,
    pub average_length: f64,
    pub languages: Vec<String>,
    pub postings: BTreeMap<String, BlockRef>,
    pub documents: BTreeMap<String, BlockRef>,
    pub graph: BTreeMap<String, BlockRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entities: Option<BlockRef>,
    pub stats: IndexStats,
}
