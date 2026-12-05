# Structural retrieval engine

GitShaman 0.2 introduces a C99 indexer, and shared Node/browser TypeScript ranking.
Analysis and queries use structural indexes. The static site and local
workspace consume the same version 2 content-addressed artifacts.

## Build and use

```sh
npm ci
# Build requirements: a POSIX platform, C99 compiler and Make.
npm run cli:build
node packages/cli/dist/cli.js init --repo /path/to/repository
node packages/cli/dist/cli.js analyze --repo /path/to/repository
node packages/cli/dist/cli.js query authenticate --mode definition --repo /path/to/repository
```

The CLI package includes its native executable and browser runtime. End users need Git and Node,
on a POSIX platform. Development builds use Make and the vendored C sources in `indexer/`. The package
workflow builds macOS ARM64/x64 and Linux ARM64/x64 archives with SHA256SUMS;
only the local host package has been exercised here. The workflow creates artifacts, without
publishing a release or npm package.

## Pipeline and artifacts

1. A serial C indexer process parses C, C++, Rust, Go, Python, JavaScript, TypeScript, Java and PHP
   through Tree-sitter. Other text remains searchable. Parse diagnostics mark partial extraction.
2. Definitions and source ranges use syntax boundaries. Large definitions split near statements
   and lines into at most 8192-byte parts. Non-symbol source is retained. Stable identities depend
   on path, qualified name and signature; cache keys include file hash and extractor version.
3. SQLite stages source records, terms, imports, bindings and call sites on disk. Resolution uses
   lexical scope and supported explicit imports. Shadowed pointers and unknown receiver types
   remain unresolved. It does not connect symbols just because their names are globally unique.
4. Immutable SHA-256 blocks contain binary postings, document metadata, call neighborhoods and
   source chunks. `engine/manifest.json` identifies a generation and references a bounded entity catalog. Native queries mmap and verify
   blocks; browser workers fetch and verify only relevant partitions with bounded caches.
5. One shared TypeScript ranking implementation combines identifier-aware BM25, exact symbol/path matches,
   reciprocal-rank fusion, two-hop resolved calls and diversity/seen-symbol penalties. Context
   citations and snippets fit a hard `cl100k_base` token budget in Node and browser runtimes.

`complete` reports whether retrieval hit candidate bounds; it is not a claim of compiler-complete
language resolution. Queries currently cap candidate discovery at 4096 IDs and source loading at
256 candidates. The response includes unresolved-call counts. Very large literals may require a
UTF-8-safe byte split. CLI source eligibility retains an explicit 8 MiB per-file limit and reports
excluded files; there is no former 5000-file or 64 KiB indexing cutoff.

`code-index.sqlite` remains a compatibility export for older entity indexes, authored guide links, existing
editor features and optional clangd enrichment. Old version 1 snapshots remain readable and are
not deleted. `analyze` creates version 2 generations and atomically switches `current.json` after
success. Snapshot copies never hard-link to mutable worktree files. Unchanged snapshot files may
share storage with earlier immutable generations. `analyze --watch` serializes rebuilds and keeps
the previous generation after a failure. It watches source directories, excluding generated state.

Hosted corpus rebuilds preserve current source downloads. Local rebuilds replace the engine
directory and copy packs and the SQLite export directly, so interrupted copies can leave an
incomplete index until a successful rebuild. R2 deployment uploads blocks before manifests;
the browser falls back to the older SQLite path when no version 2 manifest is available. The entities view still loads
SQLite on selection. Android project builds emit native artifacts, while composite Android
navigation continues through its existing adapter.

## Entity graph queries

`query` mode `entities` returns definition nodes and resolved call edges without loading source
chunks or initializing the context tokenizer. Query `*` reads the compact manifest-referenced
catalog. A symbol query or stable ID returns matching definitions and their bounded call
neighborhood. Node and browser use the same selection logic; unknown receivers do not create edges.
Responses include `totalEntities`, `complete`, and call-site evidence. The default limit is 80 nodes,
with hard bounds of 120 nodes and 400 call sites. Duplicate names keep separate stable IDs.

The Entities view draws this graph and supports search, source navigation, neighborhood queries,
zoom, and fitting. Old v2 manifests without catalogs use a bounded metadata fallback. Older SQLite
indexes display their definition nodes without interpreting file-level edges as symbol links.

The C indexer streams build progress to stderr; its JSON-lines protocol keeps stdout machine-readable.

## Verification and remaining gates

```sh
npm run engine:test
node --import tsx --test tests/engine*.node.ts
npm run test:cli
```

Node/browser parity, token budgets, immutable source citations, malformed blocks, nine grammars,
shadowed calls, incremental-versus-clean rebuilds, cancellation,
watch updates, 5002 files and a symbol after 64 KiB have regression coverage. Hosted worker and
local workspace browser tests run in Chromium and Firefox.

Known limits remain explicit: non-call references and language-specific import/receiver resolution
are incomplete; optional clangd facts currently enrich the compatibility SQLite view rather than
native retrieval. Unchanged files reuse parsing, but resolution and block export still run across
the current index. Affected-subgraph-only updates are a further optimization. Bounded query
partitions can still contain substantial metadata on very large corpora. Peak memory,
Linux-kernel scale and matched Eulix comparisons remain release gates, not demonstrated wins.
