# GitShaman CLI

Analyze a Git repository and browse it in the same workspace used by gitshaman.com:

```sh
gitshaman init
gitshaman analyze
gitshaman query "where are tokens validated?" --max-tokens 2048
gitshaman mcp
gitshaman viz
```

Analysis uses the native structural engine without loading an embedding model. Use
`analyze --watch` for updates, and `embed` or `analyze --with-embeddings` for optional SQ8
vector search. MCP tools are read-only and cite immutable indexed source.

MCP exposes `files` for paginated path discovery, `symbols` for a scoped definition catalog,
and `search` for literal text matches with line and column citations, alongside `query`,
`definition`, `references`, `callers`, `callees`, `read`, and `status`. Use `scope` to select an
indexed file or directory. `files` and `search` accept `limit` (up to 200) and `offset`, returning
`nextOffset` for pagination; restart pagination if the returned snapshot signature changes.

Use `gitshaman --help` for commands and options. Requires Git and Node.js 22.22.2 or newer.

Full documentation: [GitShaman](https://github.com/pkill37/gitshaman.com#cli).

## Development checks

From the repository root, run `npm run test:cli` to build the CLI and run its Node tests plus
the shared workspace tests in Chromium and Firefox. `npm run test:cli:coverage` builds the CLI
and reports line, branch, and function coverage for `packages/cli/src` from the Node suites.
Provider tests use local fixtures without live model requests.
