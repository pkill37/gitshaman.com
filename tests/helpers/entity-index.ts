import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { buildEngine } from '../../packages/engine/src/native';
import { sha256 } from '../../packages/cli/src/repository';
import { buildCodeMap } from '../../scripts/build-code-map';

export async function entityIndex(files: Record<string, string>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'entity-index-'));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  try {
    const manifest = await buildEngine({
      root,
      output: path.join(root, 'engine'),
      cache: path.join(root, 'cache'),
      signature: sha256(JSON.stringify(files)),
      files: Object.entries(files).map(([path, content]) => ({ path, hash: sha256(content) })),
    });
    buildCodeMap(path.join(root, 'engine'), manifest);
    return { root, manifest, close: () => fs.rmSync(root, { recursive: true, force: true }) };
  } catch (error) {
    fs.rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
export async function routeEntityIndex(
  page: Page,
  local: Awaited<ReturnType<typeof entityIndex>>,
  remote = local
) {
  await page.route('**/repos/littlekernel/lk/**/engine/**', async (route) => {
    const url = new URL(route.request().url());
    const fixture = ['localhost', '127.0.0.1'].includes(url.hostname) ? local : remote;
    const headers = { 'access-control-allow-origin': '*' };
    if (url.pathname.includes('/engine/code-map/')) {
      const file = url.pathname.split('/').at(-1)!;
      return route.fulfill({
        body: fs.readFileSync(path.join(fixture.root, 'engine/code-map', file)),
        contentType: 'application/json',
        headers,
      });
    }
    if (url.pathname.endsWith('/manifest.json'))
      return route.fulfill({ json: fixture.manifest, headers });
    const hash = url.pathname.split('/').at(-1)!;
    if (!/^[a-f0-9]{64}$/.test(hash)) return route.fulfill({ status: 404, headers });
    return route.fulfill({
      body: fs.readFileSync(path.join(fixture.root, 'engine/blocks', hash)),
      headers,
      contentType: 'application/octet-stream',
    });
  });
}
