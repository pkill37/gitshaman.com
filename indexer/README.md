# GitShaman C indexer

The application's POSIX C99 indexer. Tree-sitter parsing, parser caching, SQLite schema,
and version 2 content-addressed artifacts are built entirely from vendored C sources.
Building, running, and testing this program requires no Rust, Cargo, Node, or downloads.

The application uses this executable for parsing and index construction. Shared TypeScript
handles Node/browser retrieval and vector storage; the publication layer packs immutable blocks.

## Build and run

Requirements: a C99 compiler, GNU Make (the system `make` on macOS and most Linux
distributions), POSIX.1-2008 facilities, and a UTF-8 locale. Git is needed for the
`index` command. Python 3 is needed only for tests. The default compiler is `cc`;
`make CC=clang` or `make CC=gcc` also works.

```sh
cd indexer
make -j4
make test
make sanitize

# Choose a fresh output directory for each generation; reuse the parser cache.
./build/gitshaman-indexer index /path/to/repository /tmp/repository-index-1 /tmp/repository-cache
./build/gitshaman-indexer index /path/to/repository /tmp/repository-index-2 /tmp/repository-cache
```

The command writes its manifest as JSON to stdout and progress to stderr. It
indexes the working tree, including modified tracked files and untracked files
allowed by Git's standard ignore rules. It skips missing tracked files, binary
files containing NUL, symlinks, directories, special files, and macOS metadata.
It excludes the selected output and cache directories when they are inside the
repository. Put older index directories in `.gitignore`, or keep all generated
artifacts outside the repository. It does not recursively fetch submodules or
apply the application's additional file-selection policy.

The default cache is `OUTPUT.cache` if the fourth argument is omitted. A
non-Git source directory can be indexed with an explicit JSON build request.
Exit status is 0 for success, 1 for an operation error, and 2 for incorrect CLI
arguments. Existing output databases/manifests are refused rather than replaced.
A failed build leaves diagnostic artifacts but does not publish a manifest;
retry in a fresh output directory.

## Build requests and streaming protocol

The existing build request shape is supported:

```json
{
  "root": "/path/to/source",
  "output": "/tmp/index-generation",
  "cache": "/tmp/parser-cache",
  "signature": "snapshot-identity",
  "files": [{ "path": "src/main.c", "hash": "64-character-sha256-of-file-bytes" }],
  "force": false,
  "selectTextFiles": false,
  "progress": true
}
```

```sh
./build/gitshaman-indexer build request.json
```

`hash` must match the source bytes unless `selectTextFiles` is true and the hash
is omitted. Supplied hashes are checked even on cache hits. With text selection,
`source-content.bin` stores the original source bytes and `Files.ContentOffset`
and `Files.ContentLength` locate each file. An empty `signature` requests an
identity derived from sorted selected paths and SHA-256 hashes. `force` bypasses
parser-cache reads. Use `skipParserCache: true` to skip both parser-cache reads
and writes for a one-time build. `workers` is accepted for request compatibility, but this
implementation intentionally parses serially to keep the C code straightforward.
It never caps the number of files or truncates source at 64 KiB.

With no arguments, the process reads one JSON request per line and flushes one
JSON response per line. It continues after malformed requests or build errors.

```json
{"id":1,"op":"version"}
{"id":2,"op":"parse","request":{"path":"example.c","content":"int answer(void) { return 42; }"}}
{"id":3,"op":"build","request":{"root":"/path/to/source","output":"/tmp/index","cache":"/tmp/cache","signature":"example","files":[{"path":"main.c"}],"selectTextFiles":true}}
```

Replies are `{"id":...,"result":...}` or `{"id":...,"error":"..."}`. Supported
operations are `version`, `parse`, and `build`. Embedded NUL in JSON strings is
rejected, and a binary file in strict hash-verified mode is an error. File paths
must be relative and contain no empty, `.` or `..` components or backslashes.
Source reads use `openat` and `O_NOFOLLOW` for every component, not a path-prefix
check. Permission and resource errors fail the build rather than dropping files.

## Output and compatibility

- `manifest.json`: version 2, extractor `tree-sitter-v2.1`, artifact references,
  languages, snapshot signature, counts, and timings.
- `build.sqlite`: `Files`, `Documents`, `Calls`, `Imports`, `Bindings`, and `Terms`,
  with the existing column names and indexes. Document/call JSON is in `Data`.
- `blocks/HASH`: SHA-256-addressed source chunks, document metadata arrays,
  `GSP2` variable-length binary postings, graph arrays, and the entity catalog.
- `source-content.bin`: original source bytes, when text selection is enabled.

C, C++, Rust, Python, JavaScript/JSX, TypeScript/TSX, Go, Java, and PHP use the
original grammars. Other extensions are indexed as text. Source outside symbols
is retained as text documents. Large symbols/text are split into UTF-8-safe
chunks of at most 8,192 bytes. Malformed syntax produces partial extraction and
a diagnostic. Invalid UTF-8 is replaced for parsing, with a diagnostic; its
file hash and source spool still describe the original bytes.

Call resolution preserves the original conservative rules: lexical scope,
explicit qualification, `this`/`self`, and explicit relative imports/includes.
Shadowed identifiers, unknown receivers, and ambiguous targets remain unresolved.
There is no global name-only guessing and no compiler/type-checker semantics.

The parser cache supports the existing sharded and legacy flat layouts. Artifact
ordering is deterministic, including repeated text chunks with the same ID.
File records are committed before call resolution starts, so another SQLite
connection can inspect the parsed snapshot while resolution is running. Resolved
calls use a separate transaction; the manifest is published only after all stages
complete. Resolution reads calls in bounded row-order batches, reuses prepared
statements, and caches import paths and name lookups per file within a batch.
Posting export streams each partition in term and document order.
`sourceBytes` now counts bytes in strict builds
as well as selection builds. Identifier splitting uses the host UTF-8 locale's
Unicode character classifications; unusual Unicode categories can differ between
libc implementations. ASCII identifiers have deterministic splitting across platforms.

## Tests

```sh
make test
make sanitize     # AddressSanitizer + UndefinedBehaviorSanitizer

```

The tests cover all grammars; Rust-generated reference records and artifact
hashes; imports, scopes, static functions and shadowed calls; Unicode and chunk
boundaries; SHA-256 padding; cache corruption and incremental rebuilds; deleted
and renamed files; unsafe paths, symlinks, FIFOs and binaries; spool/SQLite/block
integrity; protocol recovery; Git discovery; and more than 5,000 input files.
Normal tests use checked-in fixtures and do not invoke Rust.

## Code layout

| File           | Responsibility                                            |
| -------------- | --------------------------------------------------------- |
| `src/main.c`   | CLI and JSON-lines protocol                               |
| `src/source.c` | Safe source reads, UTF-8 repair, Git file discovery       |
| `src/parser.c` | Tree-sitter traversal, symbols, calls, imports, chunking  |
| `src/terms.c`  | Identifier-aware term splitting                           |
| `src/index.c`  | Cache, SQLite insertion, call resolution, artifact export |
| `src/sha256.c` | SHA-256, with no external crypto dependency               |
| `src/util.c`   | JSON helpers, I/O, allocation and error handling          |

The build entry point opens a fresh staging database, inserts files, resolves
calls, exports artifacts, and publishes the manifest in that order. File parsing
and cache lookup share a per-file allocation checkpoint; artifact export uses a
checkpoint per partition. The parser collects named syntax nodes once and then
processes definitions and calls in separate passes.

Allocations belong to one request. A simple allocation list allows a checkpoint
after each source file, call-resolution row, and export partition. Resetting that
checkpoint releases its temporary memory; the complete repository is never kept
as one in-memory parse tree. `fail()` returns to the request boundary with
`setjmp`/`longjmp`; that boundary closes SQLite statements, files, and parser
resources before answering the error. This program is single-threaded.

`vendor/` contains the original generated C parsers, Tree-sitter runtime, SQLite,
and cJSON with their licenses. See `vendor/README.md`. These are built as C99;
`src/c99-compat.h` supplies the C++ grammar scanner's compile-time assertion.
Editing the generated grammar tables is unnecessary for normal maintenance.
`make clean` removes only this folder's build directories.
