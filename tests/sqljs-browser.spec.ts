import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { CODE_INDEX_BROWSER_CACHE_NAME } from '@/lib/repo-static';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';
import { getCuratedRepo } from '../src/lib/curated-repos';
import { entityIndex } from './helpers/entity-index';
import { routeCorpusRepository } from './helpers/corpus-routing';
import { expectDebugLog } from './helpers/debug-logs';

const files = { 'main.c': 'int persistedSQLiteMarker(void) { return 42; }\n' };
let fixture: Awaited<ReturnType<typeof entityIndex>>;
let database: Buffer;

test.beforeAll(async () => {
  fixture = await entityIndex(files);
  const repo = getCuratedRepo('littlekernel', 'lk')!;
  const output = path.join(fixture.root, 'code-index.sqlite');
  exportCompatibilityIndex({
    artifact: path.join(fixture.root, 'engine'),
    source: fixture.root,
    output,
    manifest: fixture.manifest,
    owner: repo.owner,
    repo: repo.repo,
    revision: repo.revision,
    includeGuides: false,
  });
  database = fs.readFileSync(output);
});
test.afterAll(() => fixture?.close());

test('SQL.js searches and caches native SQLite exports separately for local and R2 sources', async ({
  page,
}) => {
  const errors: string[] = [];
  const wasmResponses: number[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('response', (response) => {
    if (response.url().endsWith('/sql-wasm-browser.wasm')) wasmResponses.push(response.status());
  });
  await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: { tree: [{ name: 'main.c', type: 'f' }] },
    files,
  });
  let r2Available = false;
  await page.route(
    'https://pub-fed8a8778c5340c9a70aec8e22b8296d.r2.dev/repos/littlekernel/lk/**',
    async (route) => {
      const url = route.request().url();
      if (!url.endsWith('/repo-manifest.json') && !url.endsWith('/.repo-manifest.json')) {
        await route.fallback();
        return;
      }
      await route.fulfill({
        status: r2Available ? 200 : 404,
        contentType: 'application/json',
        headers: { 'access-control-allow-origin': '*' },
        body: JSON.stringify({ tree: [{ name: 'main.c', type: 'f' }] }),
      });
    }
  );
  await page.route('**/repos/littlekernel/lk/**/code-index.sqlite', (route) =>
    route.fulfill({
      body: database,
      contentType: 'application/vnd.sqlite3',
      headers: { 'access-control-allow-origin': '*' },
    })
  );

  const search = async () => {
    const button = page.getByRole('button', { name: 'File search', exact: true });
    if ((await button.getAttribute('aria-pressed')) !== 'true') await button.click();
    await page.getByRole('searchbox', { name: 'Search all files' }).fill('persistedSQLiteMarker');
    await expect(
      page.getByRole('region', { name: 'Repository file search results' })
    ).toContainText('main.c');
  };
  const cachedSources = () =>
    page.evaluate(async (name) => {
      const cache = await caches.open(name);
      const keys = await cache.keys();
      return keys
        .filter((key) => key.url.includes('/repos/littlekernel/lk/'))
        .map((key) => new URL(key.url).searchParams.get('__explorar_source'));
    }, CODE_INDEX_BROWSER_CACHE_NAME);

  await page.goto('/little-kernel/');
  await search();
  await expect.poll(() => wasmResponses).toContain(200);
  await expect.poll(cachedSources).toContain('local-filesystem');

  // Cached SQLite must still answer content searches when its network URL is unavailable.
  await page.route('**/code-index.sqlite', (route) => route.abort());
  await page.reload();
  await search();
  await page.unroute('**/code-index.sqlite');

  r2Available = true;
  await page.reload();
  await search();
  await expectDebugLog(
    page,
    (entry) =>
      entry.label === '[explorar:code-index-static] success' &&
      entry.payload?.sourceMode === 'r2-bucket',
    'Expected the R2 source to load its own SQLite export'
  );
  await expect
    .poll(cachedSources)
    .toEqual(expect.arrayContaining(['local-filesystem', 'r2-bucket']));
  expect(wasmResponses.every((status) => status === 200)).toBe(true);
  expect(errors).toEqual([]);
});
