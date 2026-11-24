import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { buildEngine } from '../packages/engine/src/native';
import { sha256 } from '../packages/cli/src/repository';
import { routeCorpusRepository } from './helpers/corpus-routing';
import type { EngineManifest } from '../packages/engine/src/types';

let root: string;
let manifest: EngineManifest;
const content =
  'int validate_token(int token) { return token > 0; }\nint authenticate(int token) { return validate_token(token); }\n';
test.beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-browser-engine-'));
  fs.writeFileSync(path.join(root, 'auth.c'), content);
  manifest = await buildEngine({
    root,
    output: path.join(root, 'engine'),
    cache: path.join(root, 'cache'),
    files: [{ path: 'auth.c', hash: sha256(content) }],
    signature: sha256(content),
  });
});
test.afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});
test('hosted structural search uses a WASM worker and immutable blocks without downloading SQLite', async ({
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
      return route.fulfill({ json: manifest, headers: { 'access-control-allow-origin': '*' } });
    const hash = url.pathname.split('/').at(-1)!;
    if (!/^[a-f0-9]{64}$/.test(hash)) return route.fulfill({ status: 404 });
    return route.fulfill({
      body: fs.readFileSync(path.join(root, 'engine/blocks', hash)),
      contentType: 'application/octet-stream',
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await page.goto('/littlekernel/lk');
  await page.getByRole('button', { name: 'File search', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search all files' }).fill('validate_token');
  const results = page.getByRole('region', { name: 'Repository file search results' });
  await expect(results).toContainText('auth.c', { timeout: 30000 });
  expect(requests.some((url) => url.includes('/engine/blocks/'))).toBe(true);
  expect(requests.some((url) => url.endsWith('/engine/worker.js'))).toBe(true);
  expect(requests.some((url) => /worker[^/]*\.ts$/.test(url))).toBe(false);
  expect(requests.some((url) => url.endsWith('/code-index.sqlite'))).toBe(false);
  expect(errors).toEqual([]);
});
