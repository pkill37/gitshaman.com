import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { test, expect } from '@playwright/test';
import { cliFixture } from './helpers/cli-fixture';
import { analyze } from '../packages/cli/src/analysis';
import { serveWorkspace } from '../packages/cli/src/server';

let root: string;
let server: http.Server;
let url: string;
test.beforeAll(async () => {
  root = cliFixture();
  fs.writeFileSync(
    path.join(root, 'README.md'),
    '# Example\n\nAuthentication and **token verification**.\n\n[Token source](src/token.ts)\n\n| Feature | Status |\n| --- | --- |\n| Search | Ready |\n\n```ts\nconst ready = true;\n```\n\n<script>window.readmeScriptRan = true</script>\n'
  );
  fs.writeFileSync(path.join(root, 'src/readme.md'), '# Nested README\n\nLocal documentation.\n');
  fs.mkdirSync(path.join(root, 'assets'));
  fs.writeFileSync(
    path.join(root, 'assets/logo icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><rect width="12" height="12" fill="blue"/></svg>'
  );
  fs.writeFileSync(
    path.join(root, 'assets/pixel.png'),
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uUAAAAASUVORK5CYII=',
      'base64'
    )
  );
  fs.appendFileSync(
    path.join(root, 'README.md'),
    '\n![Local raster](assets/pixel.png)\n\n![Local logo](assets/logo%20icon.svg?raw=1)\n\n<p align="center"><img src="assets/logo%20icon.svg" alt="HTML logo" onload="window.readmeScriptRan = true"></p>\n'
  );
  fs.appendFileSync(
    path.join(root, 'README.md'),
    '\n```mermaid\nflowchart LR\n  A[Request] --> B[Response]\n  click A "https://example.com"\n```\n\n```mermaid\nsequenceDiagram\n  Client->>Server: Query\n```\n\n```mermaid\nflowchart TD\n  A -->\n```\n'
  );
  fs.appendFileSync(
    path.join(root, 'src/readme.md'),
    '\n![Parent image](../assets/pixel.png)\n\n![Remote badge](https://images.example.test/badge.svg)\n'
  );
  fs.appendFileSync(
    path.join(root, 'src/token.ts'),
    '\nexport class TokenOptions {\n  value = "";\n}\n'
  );
  await analyze(root);
  const workspace = await serveWorkspace(root, path.resolve('packages/cli/dist/workspace'));
  server = workspace.server;
  url = workspace.url;
});
test.afterAll(async () => {
  if (server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  if (root) fs.rmSync(root, { recursive: true, force: true });
});
test('shared repository interface, local search, entities, theme, and stale state', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.setDefaultTimeout(10000);
  const external: string[] = [];
  const wasmResponses: Array<{ status: number; contentType: string }> = [];
  page.on('response', (response) => {
    if (new URL(response.url()).pathname === '/sqljs/sql-wasm-browser.wasm') {
      wasmResponses.push({
        status: response.status(),
        contentType: response.headers()['content-type'],
      });
    }
  });
  page.on('request', (request) => {
    if (!request.url().startsWith(new URL(url).origin) && /^https?:/.test(request.url()))
      external.push(request.url());
  });
  await page.goto(url);
  await expect(page.getByRole('button', { name: 'File editor', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.getByRole('button', { name: 'Entities', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'File search', exact: true }).click();
  expect(wasmResponses).toEqual([]);
  await page.getByRole('searchbox', { name: 'Search all files' }).fill('auth');
  const results = page.getByRole('region', { name: 'Repository file search results' });
  await expect(results).toContainText('auth.ts');
  await results.getByText('auth.ts', { exact: true }).first().click();
  await expect(page.locator('.monaco-editor').first()).toBeVisible();
  await expect(page.locator('.monaco-editor').first()).toContainText('authenticate');
  await page.getByRole('tab', { name: 'Source map', exact: true }).click();
  await page.getByRole('button', { name: 'Entities', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('TokenOptions');
  const entity = page.locator('.entity-list-row').filter({ hasText: 'TokenOptions' }).first();
  await expect(entity).toBeVisible();
  await entity.click();
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');
  await page.getByRole('button', { name: 'Use light theme' }).click();
  await expect(page.locator('main.vscode-theme-light')).toBeVisible();
  fs.appendFileSync(path.join(root, 'src/auth.ts'), '\nexport const changed = true;');
  await expect(
    page.getByRole('status').filter({ hasText: 'Source changed since analysis' })
  ).toContainText('Source changed since analysis', {
    timeout: 20000,
  });
  await page.reload();
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');
  await expect(page.locator('main.vscode-theme-light')).toBeVisible();
  expect(external).toEqual([]);
  expect(errors).toEqual([]);
});

test('file URLs retain focus and authorization across reloads', async ({ page }) => {
  const target = new URL(url);
  target.searchParams.set('file', 'src/token.ts');
  target.searchParams.set('line', '2');
  await page.goto(target.toString());
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');
  await expect(page).toHaveURL(/\?file=src%2Ftoken.ts&line=2$/);
  await page.reload();
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');
  await page.getByRole('button', { name: 'File editor', exact: true }).click();
  await page.getByRole('button', { name: 'File editor', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Repository file tree' })).toBeVisible();
});

test('README selections render in the Guide without opening editor tabs', async ({ page }) => {
  await page.route('https://images.example.test/badge.svg', (route) =>
    route.fulfill({
      contentType: 'image/svg+xml',
      body: '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><rect width="24" height="12" fill="green"/></svg>',
    })
  );
  await page.goto(url);
  const guide = page.locator('#repository-guide-panel');
  const preview = guide.locator('[data-markdown-preview="README.md"]');
  await expect(preview.getByRole('heading', { name: 'Example', exact: true })).toBeVisible({
    timeout: 20000,
  });
  for (const name of ['Local raster', 'Local logo', 'HTML logo']) {
    const image = preview.getByRole('img', { name, exact: true });
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
    await expect(image).toHaveAttribute('src', /^blob:/);
    await expect(image).not.toHaveAttribute('onload');
  }
  expect(
    await page.evaluate(() => (window as Window & { readmeScriptRan?: boolean }).readmeScriptRan)
  ).toBeUndefined();
  await preview.getByRole('link', { name: 'Token source', exact: true }).click();
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');
  const tree = page.getByRole('region', { name: 'Repository file tree' });
  await page.getByRole('button', { name: 'Hide guide sidebar', exact: true }).click();
  await tree.getByText('README.md', { exact: true }).click();
  await expect(preview.getByRole('heading', { name: 'Example', exact: true })).toBeVisible();
  await expect(preview.locator('strong')).toHaveText('token verification');
  await expect(preview.getByRole('table')).toContainText('Ready');
  await expect(preview.locator('pre')).toContainText('const ready = true;');
  await expect(preview.locator('script')).toHaveCount(0);

  await expect(page.locator('.vscode-tab[title="README.md"]')).toHaveCount(0);
  await expect(page.locator('.monaco-editor').first()).toContainText('token.length');

  const nested = new URL(url);
  nested.searchParams.set('file', 'src/readme.md');
  await page.goto(nested.toString());
  await expect(
    guide.locator('[data-markdown-preview="src/readme.md"]').getByRole('heading', {
      name: 'Nested README',
    })
  ).toBeVisible();

  await expect(page.locator('.vscode-tab[title="src/readme.md"]')).toHaveCount(0);
  for (const name of ['Parent image', 'Remote badge']) {
    const image = guide.getByRole('img', { name, exact: true });
    await expect
      .poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth))
      .toBeGreaterThan(0);
  }
  await page.reload();
  await expect(guide.locator('[data-markdown-preview="src/readme.md"]')).toBeVisible();
});

test('README diagrams render with Pele, follow the theme, and isolate invalid syntax', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(url);
  const preview = page.locator('[data-markdown-preview="README.md"]');
  const diagrams = preview.locator('[data-diagram]');
  await expect(diagrams).toHaveCount(3);
  const flowchart = diagrams.nth(0).locator('svg.pele-flowchart');
  await expect(flowchart).toBeVisible();
  await expect(flowchart).toContainText('Request');
  await expect(flowchart.locator('a')).toHaveCount(0);
  await expect(diagrams.nth(1).locator('svg.pele-sequence')).toBeVisible();
  await expect(diagrams.nth(1)).toContainText('Query');
  await expect(diagrams.nth(2)).toHaveAttribute('data-diagram-error', 'true');
  await expect(diagrams.nth(2)).toContainText('Parse error');

  const color = () =>
    flowchart.evaluate((element) => getComputedStyle(element).getPropertyValue('--pele-fg').trim());
  const darkColor = await color();
  await page.getByRole('button', { name: 'Use light theme', exact: true }).click();
  await expect.poll(color).not.toBe(darkColor);
  await page.getByRole('button', { name: 'Use dark theme', exact: true }).click();
  await expect.poll(color).toBe(darkColor);
  await page.reload();
  await expect(preview.locator('svg.pele')).toHaveCount(2);
  expect(errors).toEqual([]);
});

test('Find References opens the shared file-search view', async ({ page }) => {
  const target = new URL(url);
  target.searchParams.set('file', 'src/auth.ts');
  await page.goto(target.toString());
  await expect(page.locator('.monaco-editor').first()).toContainText('authenticate');
  const focused = await page.evaluate(async () => {
    const api = (
      window as Window & {
        __explorarTestApi?: { focusSymbol: (symbol: string) => Promise<boolean> };
      }
    ).__explorarTestApi;
    return api?.focusSymbol('authenticate');
  });
  expect(focused).toBe(true);
  await page.keyboard.press('Shift+F12');
  await expect(page.getByRole('button', { name: 'File search', exact: true })).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await expect(page.getByRole('searchbox', { name: 'Search all files' })).toHaveValue(
    'authenticate'
  );
  const results = page.getByRole('region', { name: 'Repository file search results' });
  await expect(results.locator('.vscode-tree-search-row').first()).toContainText('authenticate');
});

test('local code map reads the precomputed map from the workspace', async ({ page }) => {
  const mapRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/code-map') mapRequests.push(request.url());
  });
  await page.goto(url);
  await page.getByRole('button', { name: 'Code map', exact: true }).click();
  const map = page.getByRole('region', { name: 'Code map' });
  await expect(map.locator('.code-map-building').first()).toBeVisible();
  expect(
    mapRequests.some((request) => new URL(request).searchParams.get('file') === 'manifest.json')
  ).toBe(true);
  expect(
    mapRequests.some((request) =>
      /^\d+\.json$/.test(new URL(request).searchParams.get('file') ?? '')
    )
  ).toBe(true);
});
