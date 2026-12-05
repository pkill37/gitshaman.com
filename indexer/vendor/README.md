# Vendored C dependencies

All dependencies are compiled into the executable. No system SQLite or crypto
library, runtime package manager, Rust code, or network download is needed.

| Dependency | Version | Source | License |
| --- | --- | --- | --- |
| Tree-sitter runtime | 0.25.10 | https://github.com/tree-sitter/tree-sitter | MIT |
| C grammar | 0.24.2 | https://github.com/tree-sitter/tree-sitter-c | MIT |
| C++ grammar | 0.23.4 | https://github.com/tree-sitter/tree-sitter-cpp | MIT |
| Rust grammar | 0.24.2 | https://github.com/tree-sitter/tree-sitter-rust | MIT |
| Python grammar | 0.25.0 | https://github.com/tree-sitter/tree-sitter-python | MIT |
| JavaScript grammar | 0.25.0 | https://github.com/tree-sitter/tree-sitter-javascript | MIT |
| TypeScript and TSX grammars | 0.23.2 | https://github.com/tree-sitter/tree-sitter-typescript | MIT |
| Go grammar | 0.25.0 | https://github.com/tree-sitter/tree-sitter-go | MIT |
| Java grammar | 0.23.5 | https://github.com/tree-sitter/tree-sitter-java | MIT |
| PHP grammar | 0.24.2 | https://github.com/tree-sitter/tree-sitter-php | MIT |
| SQLite amalgamation | 3.46.0 | https://www.sqlite.org/2024/sqlite-amalgamation-3460000.zip | Public domain |
| cJSON | 1.7.19 | https://github.com/DaveGamble/cJSON/tree/v1.7.19 | MIT |

Tree-sitter and grammar sources were copied from the exact published source
packages used by the existing Cargo.lock. SQLite's `sqlite3.c` and `sqlite3.h`
were copied from `libsqlite3-sys` 0.30.1's bundled `sqlite3/` directory. cJSON's
source, header and license were copied from its v1.7.19 tag. MIT licenses live
beside each dependency; Tree-sitter's Unicode-data license is also retained in
`tree-sitter/src/unicode/LICENSE`. SQLite's public-domain notice is at the top
of both amalgamation files. `versions.json` records the grammar package versions.

Only C sources, headers, common scanners, and licenses are needed from grammar
packages. TypeScript's two grammars share `common/scanner.h`; PHP's `php` grammar
also uses `common/scanner.h`. The runtime keeps its `src/` and `include/` trees.
The large files are generated parser tables, not handwritten application code.

To update a grammar, replace its generated C parser, scanner, headers and shared
scanner files from a matching source release. Keep its license and update the
version list. If extraction behavior changes, bump the extractor identity in
`src/indexer.h` so incompatible parser-cache records are not reused. Run both
the test suite and the optional Rust comparison before claiming format parity.
