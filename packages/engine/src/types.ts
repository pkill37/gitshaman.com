export interface EngineDocument {
  id: string;
  path: string;
  name: string;
  qualifiedName: string;
  scope: string;
  kind: string;
  language: string;
  startLine: number;
  endLine: number;
  startByte: number;
  endByte: number;
  signature: string;
  parentId: string | null;
  contentHash: string;
  length: number;
  content?: string;
  exported: boolean;
}
export interface EngineCall {
  source: string;
  target: string | null;
  path: string;
  name: string;
  expression: string;
  line: number;
  byte: number;
  scope: string;
  candidates: string[];
  evidence: string;
}
export interface EngineQuery {
  query: string;
  anchors?: string[];
  knownSymbols?: string[];
  maxTokens?: number;
  limit?: number;
  scope?: string;
  sourcePath?: string;
  line?: number;
  mode?: 'entities' | 'structural' | 'definition' | 'references' | 'callers' | 'callees';
  entityFilter?: 'records' | 'all';
}
interface EngineHit {
  id: string;
  path: string;
  name: string;
  startLine: number;
  endLine: number;
  snippet: string;
  score: number;
  evidence: string[];
}
export interface EngineResponse {
  version: 2;
  snapshot: string;
  complete: boolean;
  durationMs: number;
  results: EngineHit[];
  context: string;
  tokens: number;
  tokenizer: 'cl100k_base';
  unresolvedCalls: number;
  totalEntities?: number;
  definitions?: EngineDocument[];
  relatedDocuments?: EngineDocument[];
  calls?: EngineCall[];
  freshness?: { stale: boolean | null; changed: string[] };
}
export interface EngineStats {
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  parsedFiles: number;
  reusedFiles: number;
  diagnosticFiles: number;
  skippedFiles?: number;
  sourceBytes?: number;
  durationMs: number;
  parseAndInsertMs?: number;
  resolveMs?: number;
  artifactsMs?: number;
}
export interface BlockReference {
  hash: string;
  size: number;
}
interface BlockPack {
  data: string;
  index: BlockReference;
}
export interface EngineManifest {
  version: 2 | 3;
  extractor: string;
  signature: string;
  documentCount: number;
  averageLength: number;
  languages: string[];
  postings: Record<string, BlockReference>;
  documents: Record<string, BlockReference>;
  graph: Record<string, BlockReference>;
  entities?: BlockReference;
  records?: BlockReference;
  packs?: Record<string, BlockPack>;
  stats: EngineStats;
}
export type EnginePostings = Record<string, Array<[string, number]>>;
