# Test suite

The suite covers native indexing, CLI commands, deployment, repository UI, SEO, accessibility,
and browser integration. Pure routing and parsing checks run in Node rather than in each browser.

## Commands

```bash
# Build native and CLI assets, then run Node, Chromium, Firefox, and mobile Chromium tests
npm test

# One file while iterating
npx playwright test tests/quality.spec.ts

# CLI and C indexer/Node/browser retrieval integration (build packaged CLI assets first)
npm run cli:build
node --import tsx --test tests/cli*.node.ts tests/engine*.node.ts

# C99 indexer integration tests
npm run engine:test

# Real Android repo integration using an official git-repo source checkout
REPO_TEST_TOOL=/path/to/git-repo/repo node --import tsx --test tests/android-repo.node.ts
```

C indexer integration tests cover deterministic artifacts, incremental cache reuse and recovery,
edits/deletions/renames, stale source hashes, unsafe paths and escaping symlinks, empty indexes,
invalid UTF-8 diagnostics, and incompatible or corrupted artifacts. CLI indexer tests exercise
argument boundaries, generation publication after renames/deletions, and packaged query commands
with JSON citations, token budgets, call edges, and missing-index errors.

Browser search tests build tiny native indexes in temporary directories. They exercise immutable
flat and packed blocks, SQLite fallback, SQL.js WASM loading, persistent browser caching, and
separation of local and R2 sources without requiring downloaded repositories.

The Android repo integration creates tiny local Git remotes and runs the actual `repo` tool
offline. It covers included manifests, non-default groups, copyfile mappings, and commit pins.
It also injects invalid macOS metadata into repo's command and local-manifest directories.
Set `REPO_TEST_ROOT=.cache` to exercise the checkout on the project's filesystem.
It is skipped when `REPO_TEST_TOOL` is unset; the normal Android tests use recorded command fixtures.

## Server behavior

`playwright.config.ts` starts the app automatically when a browser-backed spec needs it:

- default: `node --import tsx scripts/generate-guide-registry.ts && node --import tsx scripts/prepare-public-assets.ts --dev && node --import tsx scripts/test-dev-server.ts --port 38080`

Override the target with `BASE_URL` or `PLAYWRIGHT_PORT`.

## Local corpus tests

Cached-index and authored guide-reference checks also validate repository data under `repos/`.
They skip when the required corpus is absent. To exercise them locally, run:

```bash
npm run corpus:sync
npm test
```

Prepared Android corpus snapshots are opt-in browser coverage:

```bash
ANDROID_REAL_CORPUS=1 npx playwright test tests/android-workspace.spec.ts
```

## Helpers

Shared test helpers live in `tests/helpers/`:

- `android-repo.ts` provides recorded Android repo-tool command fixtures.
- `cli-fixture.ts` creates temporary Git repositories for CLI integration.
- `corpus-routing.ts` mocks local/R2 corpus requests.
- `curated-repos.ts` keeps curated route samples in one place.
- `debug-logs.ts` reads and waits for browser debug log entries.
- `entity-index.ts` builds and serves temporary native indexes.
- `page-actions.ts` contains common UI actions such as opening a file from the tree.

Prefer helpers over duplicating route setup, debug-log polling, or file-tree navigation in specs.

## Notes

- CI uses Playwright retries and two workers through `playwright.config.ts`.
- Test output and reports are written under `out/`.
- Playwright captures screenshots on failure; specs do not write fixed screenshot paths.
