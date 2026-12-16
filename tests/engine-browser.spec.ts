import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { routeCorpusRepository } from './helpers/corpus-routing';
import { entityIndex } from './helpers/entity-index';
import type { EngineManifest } from '../packages/engine/src/types';
import { packEngineBlocks } from '../scripts/pack-engine-blocks';

let fixture: Awaited<ReturnType<typeof entityIndex>>;
let packedManifest: EngineManifest;
const content =
  'int validate_token(int token) { return token > 0; }\nint authenticate(int token) { return validate_token(token); }\n';
test.beforeAll(async () => {
  fixture = await entityIndex({ 'auth.c': content });
  packedManifest = packEngineBlocks(path.join(fixture.root, 'engine'), fixture.manifest).manifest;
});
test.afterAll(() => fixture?.close());
for (const layout of ['flat', 'packed', 'packed-full-response'] as const)
  test(`hosted structural search uses ${layout} immutable blocks without downloading SQLite`, async ({
    page,
  }) => {
    test.setTimeout(60000);
    const errors: string[] = [],
      requests: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('request', (request) => requests.push(request.url()));
    await routeCorpusRepository({
      page,
      owner: 'littlekernel',
      repo: 'lk',
      manifest: { tree: [{ name: 'auth.c', type: 'f' }] },
      files: { 'auth.c': content },
    });
    await page.route('**/repos/littlekernel/lk/**/engine/**', async (route) => {
      const url = new URL(route.request().url());
      if (url.pathname.endsWith('/manifest.json'))
        return route.fulfill({
          json: layout === 'flat' ? fixture.manifest : packedManifest,
          headers: { 'access-control-allow-origin': '*' },
        });
      const hash = url.pathname.split('/').at(-1)!;
      if (!/^[a-f0-9]{64}$/.test(hash)) return route.fulfill({ status: 404 });
      const bytes = fs.readFileSync(
        path.join(
          fixture.root,
          url.pathname.includes('/packs/') ? 'engine/packs' : 'engine/blocks',
          hash
        )
      );
      const range = route.request().headers().range;
      if (range && layout !== 'packed-full-response') {
        const [, first, last] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
        return route.fulfill({
          status: 206,
          body: bytes.subarray(Number(first), Number(last) + 1),
          headers: {
            'access-control-allow-origin': '*',
            'content-range': `bytes ${first}-${last}/${bytes.length}`,
          },
        });
      }
      return route.fulfill({
        body: bytes,
        contentType: 'application/octet-stream',
        headers: { 'access-control-allow-origin': '*' },
      });
    });
    await page.goto('/little-kernel/', { waitUntil: 'networkidle' });
    await expect(page.getByRole('region', { name: 'Repository file tree' })).toContainText(
      'auth.c'
    );
    expect(requests.some((url) => url.includes('/engine/'))).toBe(false);
    await page.getByRole('button', { name: 'File search', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Search all files' }).fill('validate_token');
    const results = page.getByRole('region', { name: 'Repository file search results' });
    await expect(results).toContainText('auth.c', { timeout: 30000 });
    expect(
      requests.some((url) => url.includes(layout === 'flat' ? '/engine/blocks/' : '/engine/packs/'))
    ).toBe(true);
    expect(requests.some((url) => url.endsWith('/engine/worker.js'))).toBe(true);
    expect(requests.some((url) => /worker[^/]*\.ts$/.test(url))).toBe(false);
    expect(requests.some((url) => url.endsWith('/code-index.sqlite'))).toBe(false);
    expect(errors).toEqual([]);
  });
