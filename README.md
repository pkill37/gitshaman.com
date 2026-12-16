# [gitshaman.com](https://gitshaman.com)

![GitShaman.com](public/og.png)

[![Discord community](https://dcbadge.limes.pink/api/server/fuXYz44tSs)](https://discord.gg/fuXYz44tSs)
[![Featured on Hacker News](https://hackerbadge.now.sh/api?id=46066280)](https://news.ycombinator.com/item?id=46066280)

Explore source through curated guides, indexed search, Monaco navigation, and entity graphs.
Use [gitshaman.com](https://gitshaman.com) for curated projects or the CLI for local Git repositories.
Analysis and retrieval use native structural indexes.

For public GitHub repositories, replace `github.com` with `gitshaman.com` in the URL.
Unindexed repositories support source browsing and heuristic navigation.

## Requirements

- Git, Node.js **22.22.2+**, and a POSIX platform.
- Native indexing and CLI source builds require a C99 compiler and Make.
- Packaged CLI archives include native and browser assets.
- Python 3 runs Android's `repo` tool and native tests.
- Browser tests require Playwright browsers.
- R2 deployment requires AWS CLI.

## Local development

```bash
npm ci
npm run dev # http://localhost:3000
```

Development prepares Monaco and retrieval workers, SQL.js, and the guide registry, and links
existing sources into `public/repos`. Starting the website does not download sources or compile
the native indexer.

Set `NEXT_PUBLIC_R2_PUBLIC_BASE_URL` in `.env.local` to use a public R2 or custom-domain origin;
see [.env.example](.env.example). Each repository automatically uses R2 when its manifest or
Android workspace is available, otherwise local `/repos/` files. The file tree, editor, and indexes
use the same source. There is no storage switcher or saved storage preference.
A complete local Android workspace takes priority over an R2 copy containing only manifest files.

For local sources, run `npm run corpus:sync -- --only=owner/repo` with a configured repository.
Sync downloads and indexes sources, building the native engine only when needed. If development
started before `repos/` existed, restart it afterward to create the public corpus link.

Guides live in `docs/`: use the [existing guides](docs/) as examples, follow the
[guide format](CONTRIBUTING.md), and run `npm run guides` to generate imports and validate Markdown,
prose, and metadata. Use `npm run guides:refs` to also check source references against downloaded
repositories. Pele renders diagrams from `mermaid` fences.

## Browser extension

Run `npm run extension:build` to build the Chrome and Firefox Source Companion.
Open GitHub files in Gitshaman from the toolbar, or use its DevTools panel to search
loaded source, discover GitHub references, and inspect source-map directives locally.
See [installation and limits](packages/webextension/README.md). Run `npm run test:extension`
for package checks and Chromium/Firefox UI tests.

## CLI

```bash
npm run cli:build
npm link ./packages/cli
cd /path/to/repository

gitshaman init
gitshaman analyze
gitshaman query "where are tokens validated?" --max-tokens 2048
gitshaman viz
```

Alternatively, use `node packages/cli/dist/cli.js <command> --repo /path/to/repository` from this
checkout. For development, use `npm run cli -- <command>` after building assets.

`init` creates `gitshaman.json` and `.gitshamanignore`, and ignores generated `.gitshaman/` state.
Global options: `--repo <directory>`, `--json`, and `--help`.

| Command         | Purpose                                    |
| --------------- | ------------------------------------------ |
| `init`          | Initialize a Git worktree.                 |
| `analyze`       | Build structural indexes.                  |
| `query <text>`  | Retrieve cited source or navigate symbols. |
| `viz`           | Open the local browser workspace.          |
| `parser [path]` | Inspect extracted symbols.                 |
| `version`       | Show component versions.                   |
| `verify`        | Check assets and indexes.                  |
| `checksum`      | Refresh source checksums.                  |

### Analysis and search

Tree-sitter parses C, C++, Rust, Go, Python, JavaScript, TypeScript, Java, and PHP; other eligible
text remains searchable. Shared Node/browser ranking returns cited results within a `cl100k_base`
token budget.

```bash
gitshaman query authenticate --mode definition
gitshaman query authenticate --mode callers
gitshaman query "token validation" --anchors authenticate --scope src --max-tokens 1024
gitshaman query "*" --mode entities
gitshaman analyze --watch
```

Modes: `structural`, `entities`, `definition`, `references`, `callers`, and `callees`.
`--anchors` accepts comma-separated symbols; `--scope` selects a relative file or directory.

Analysis reads the working tree; `--committed` selects `HEAD`, `--force` rebuilds, and `--watch`
automates updates. Unchanged files reuse parsing. Successful builds publish immutable snapshots;
failures preserve the previous snapshot. Queries cite indexed source; the workspace reports later edits.

Configure `analysis.languages` (`[]` means all), Git-style `analysis.exclude` patterns, or
`.gitshamanignore`. Set `analysis.enrichment` to `auto` for optional compiler enrichment;
the default is `off`.

`viz` serves an authenticated workspace on `127.0.0.1`. Options: `--port 3001`, `--no-open`.
Stop servers and watchers with Ctrl+C.

## Curated corpus

Hosted sources and indexes live in `repos/<owner>/<repo>/<revision>/`, separate from CLI state.
Configuration lives in [src/lib/curated-repos.ts](src/lib/curated-repos.ts).

```bash
npm run corpus:sync     # download and index all repositories without compiler enrichment
npm run corpus:sync -- --list # list configured repositories without building or downloading
npm run corpus:semantic # prepare compilation databases
npm run corpus:check    # validate cached indexes
```

AOSP, LineageOS, and GrapheneOS use the official `repo` tool and a shared configured baseline.
A pinned, checksum-verified launcher is cached under `.cache/tools/android-repo` when absent from PATH.

```bash
npm run corpus:sync -- --android --list                  # list Android workspaces
npm run corpus:sync -- --android                         # sync Android workspaces only
npm run corpus:sync -- --only=LineageOS/android           # sync LineageOS only
npm run corpus:sync -- --only=LineageOS/android --refresh # refresh project locks and rebuild
```

Sync selects only each repository's configured core projects before fetching, uses shallow
history, and removes Git metadata before indexing. `--refresh` resolves Android project revisions
again instead of reusing existing locks and cached workspaces. Review changes in
[src/curated/android-locks/](src/curated/android-locks/) and run `npm run corpus:check` before publishing.
The workspace provides platform source, a manifest view, and project-scoped search. Composite
navigation uses text-occurrence references and heuristic Java, Kotlin, and AIDL type lookup.

### Indexing controls

Index builds use temporary files beside their destination and remove them after each build.
Parser caches and the default performance report live in `.cache/code-index/`.

Sync reuses pinned sources when only indexes are stale. Use `npm run corpus:sync -- --reindex`
to rebuild indexes, including Android component indexes, from downloaded sources.
Android workspace builds run in the index worker with the same concurrency limit and timeout.
`corpus:check` uses the same source and index readiness checks as sync.

| Variable                       | Purpose                                 |
| ------------------------------ | --------------------------------------- |
| `CODE_INDEX_CONCURRENCY`       | Concurrent indexing jobs.               |
| `REPO_DOWNLOAD_CONCURRENCY`    | Concurrent downloads.                   |
| `CODE_INDEX_TIMEOUT_MS`        | Worker deadline; default six hours.     |
| `CODE_INDEX_SKIP_PARSER_CACHE` | Set to `1` to disable the parser cache. |
| `CODE_INDEX_STATS_PATH`        | JSON performance report path.           |

## Build and deployment

```bash
npm run build # static shell in out/
npm run start # preview the exported website on port 3000
```

Builds validate guides, prepare browser assets, and export Next.js. They do not download repository
sources or compile the native indexer. Use `npm run corpus:sync` to prepare repository data explicitly.
Run `npm run corpus:sync && npm run guides:refs` for full local source-reference validation.
`guides:refs` skips repositories that have not been downloaded.
Cloudflare Pages serves the static export without Pages Functions or Workers. The explorer
fetches source files and precomputed indexes directly from the configured public R2 address.
The build exports a small [sitemap](src/app/sitemap.ts) containing only the homepage and curated
repository pages; corpus deployment does not generate or publish sitemaps. Old standalone
`/<slug>/file/*` and `/sitemap/*` URLs return 404. Other unknown GitHub routes use the app-shell
fallback. Broad repository rewrites can capture Next.js route data and images.

To clean local index outputs while keeping downloaded repository sources:

```bash
npm run corpus:clean                                   # preview indexes and staging files
npm run corpus:clean -- --staging-only                # preview temporary staging directories
npm run corpus:clean -- --apply --repo=torvalds/linux # clean one repository
npm run corpus:clean -- --apply --include-cache       # clean all indexes and the parser cache
```

Stop indexing workers before applying cleanup. Repositories marked as running are
skipped; after confirming a marker is stale, `--ignore-running` includes it. Removing local indexes
requires a subsequent `npm run corpus:sync` to rebuild them. The `.index-*` directories contain
temporary build databases and content-addressed blocks; interrupted builds may leave them behind.
The script preserves source manifests and downloaded source files.

For R2 uploads, configure `CLOUDFLARE_ACCOUNT_ID`, `R2_BUCKET_NAME`, `R2_ACCESS_KEY_ID`, and
`R2_SECRET_ACCESS_KEY` in the environment or uncommitted `.env.local`, `.env.production.local`,
or `.env.production` files.

```bash
npm run corpus:deploy              # upload changed or missing artifacts
npm run corpus:deploy -- --only=torvalds/linux # deploy one curated repository
npm run work -- trusted-firmware-a # download, index, upload, and clean one repository
```

Deployment checks the same source and index readiness as sync, then verifies immutable data
before publishing manifests and Android workspace pointers;
older revisions remain untouched. Hash caches live in `.cache/r2-deploy`. Set `R2_DEPLOY_VERIFY=1`
to rehash, or `R2_SYNC_CONCURRENCY` to change upload concurrency (default `2`).
Repeat `--only` to select multiple repositories. Partial deployments retain other repositories in
the published corpus manifest and require their existing deployment inventories; run partial
deployments sequentially so they do not overwrite each other's manifest updates.

`work` uses the same sync pipeline as `corpus:sync`, then uploads the selected repository.
It refuses existing checkouts and removes its downloaded revision after completion or handled
failure. Run repositories sequentially to bound disk use. Builds alone do not deploy.

## Architecture and limits

The native indexer emits immutable blocks for shared Node/browser retrieval. Hosted blocks are
packed for verified HTTP range reads. Compatibility SQLite supports editor features, guide links,
older indexes, and optional C-family `clangd` enrichment.

**Entities** shows bounded definition nodes and confirmed call edges with stable symbol IDs.
Older SQLite indexes provide nodes without inferred symbol edges. **Semantic Graph** loads SQLite
relationships on selection. Source-only resolution remains partial: ambiguous receivers stay
unresolved, references cover resolved calls, and native data-flow extraction is unavailable.

Incremental parsing reuses files; resolution and export still cover the index.
Interrupted local corpus copies need a successful rebuild. Deployment checks source and index
readiness before uploading.
See [the engine documentation](packages/engine/README.md) for formats, compatibility, and limits.

## Tests and checks

```bash
npx playwright install chromium firefox # install browsers once
npm test                               # Node, Chromium, Firefox, and mobile Chromium
npm run test:cli                        # CLI and local workspace tests
npm run test:cli:coverage               # CLI Node coverage
npm run engine:test                     # native indexer tests
npm run lint                            # types, ESLint, formatting, guides, duplicates, unused code
npm run lint:knip                       # unused files, exports, and dependencies
```

Tests build assets and start servers automatically; reports go under `out/`. Downloaded sources
are optional for the main suite. See [tests/README.md](tests/README.md) for corpus and Android checks.

`npm run clean` deletes downloads, generated assets, local `.gitshaman/` state, builds, caches,
reports, and `node_modules`, keeping source, configuration, environment files, and lockfiles.
Reinstall with `npm ci`.
