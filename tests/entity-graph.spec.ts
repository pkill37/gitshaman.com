import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { entityIndex, routeEntityIndex } from './helpers/entity-index';
import { routeCorpusRepository } from './helpers/corpus-routing';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';

const files = {
  'main.c':
    'int helper(void) { return 1; }\nint entry(void) { return helper(); }\nstruct Settings { int enabled; };\nint unrelated(void) { return 2; }\n',
  'other.c':
    'struct Settings { int value; };\nint helper(void) { return 2; }\nint other_entry(void) { return helper(); }\n',
  'model.cpp':
    'class Device { public: int id; int read() { return id; } };\nclass Forward;\nusing Alias = Device;\n',
};
let fixture: Awaited<ReturnType<typeof entityIndex>>;
test.beforeAll(async () => {
  fixture = await entityIndex(files);
});
test.afterAll(() => fixture?.close());

test('Entities shows record definitions and opens their source', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const requests = await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: {
      tree: [
        { name: 'main.c', type: 'f' },
        { name: 'other.c', type: 'f' },
      ],
    },
    files,
  });
  await routeEntityIndex(page, fixture);
  await page.goto('/littlekernel/lk');
  await page.getByRole('button', { name: 'Entities', exact: true }).click();
  const region = page.getByRole('region', { name: 'Entities', exact: true });
  await expect(region.getByRole('list', { name: 'Entity definitions' })).toBeVisible();
  await expect(region.getByRole('toolbar')).toHaveCount(0);
  await expect(region.locator('.entity-list-row')).toHaveCount(3);
  await expect(region.locator('svg')).toHaveCount(0);
  await expect(
    region.getByRole('button', { name: 'Device, class, model.cpp:1', exact: true })
  ).toBeVisible();
  const rows = region.locator('.entity-list-row');
  await expect(rows.locator('.entity-list-name')).toHaveText(['Device', 'Settings', 'Settings']);
  const bounds = await rows.first().boundingBox();
  expect(bounds?.height).toBeLessThanOrEqual(44);
  expect(await region.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
  await region.screenshot({ path: testInfo.outputPath('entities-list.png') });
  expect(requests.all.some((url) => url.endsWith('/code-index.sqlite'))).toBe(false);
  expect(requests.all.some((url) => url.endsWith('/main.c'))).toBe(false);
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('helper');
  await expect(region).toContainText('No structs or classes match this query.');
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('Settings');
  await expect(region.locator('.entity-list-row')).toHaveCount(2);
  await expect(region.getByRole('status', { name: 'Entity count' })).toContainText('2');
  const entity = region.getByRole('button', { name: 'Settings, struct, main.c:3', exact: true });
  await entity.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.monaco-editor').first()).toContainText('Settings');
  expect(errors).toEqual([]);
});

test('older SQLite indexes show distinct entities in the compact list', async ({ page }) => {
  const output = path.join(fixture.root, 'legacy.sqlite');
  exportCompatibilityIndex({
    artifact: path.join(fixture.root, 'engine'),
    source: fixture.root,
    output,
    manifest: fixture.manifest,
    owner: 'littlekernel',
    repo: 'lk',
    revision: 'test',
    includeGuides: false,
  });
  await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: { tree: [{ name: 'main.c', type: 'f' }] },
    files,
  });
  await page.route('**/repos/littlekernel/lk/**/code-index.sqlite', (route) =>
    route.fulfill({
      body: fs.readFileSync(output),
      contentType: 'application/vnd.sqlite3',
      headers: { 'access-control-allow-origin': '*' },
    })
  );
  await page.goto('/littlekernel/lk');
  await page.getByRole('button', { name: 'Entities', exact: true }).click();
  const region = page.getByRole('region', { name: 'Entities', exact: true });
  await expect(region.locator('.entity-list-row').first()).toBeVisible();
  await expect(region.locator('svg')).toHaveCount(0);
  await expect(region.getByRole('complementary')).toHaveCount(0);
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('Settings');
  await expect(region.locator('.entity-list-row')).toHaveCount(2);
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('helper');
  await expect(region.locator('.entity-list-row')).toHaveCount(0);
  await page.getByRole('button', { name: 'Code map', exact: true }).click();
  const map = page.getByRole('region', { name: 'Code map' });
  await expect(map.getByRole('alert')).toContainText('No precomputed code map is available');
  await expect(map.locator('.code-map-building')).toHaveCount(0);
});

test('code map opens indexed symbols and supports zoom', async ({ page }) => {
  await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: { tree: [{ name: 'main.c', type: 'f' }] },
    files,
  });
  await routeEntityIndex(page, fixture);
  await page.goto('/littlekernel/lk');
  await page.getByRole('button', { name: 'Code map', exact: true }).click();
  const map = page.getByRole('region', { name: 'Code map' });
  const entry = map.locator('.code-map-building').filter({ hasText: 'entry' }).first();
  const helper = map.locator('.code-map-building').filter({ hasText: 'helper' }).first();
  await expect(entry).toBeVisible();
  const source = await entry.getAttribute('data-entity-id');
  const target = await helper.getAttribute('data-entity-id');
  await expect(map.locator(`path[data-source="${source}"][data-target="${target}"]`)).toHaveCount(
    1
  );
  await expect(map.locator(`path[data-source="${target}"][data-target="${source}"]`)).toHaveCount(
    0
  );
  const overviewCount = await map.locator('.code-map-building').count();
  await expect(map.locator('path[data-relationship="contains"]')).toHaveCount(1);
  const symbol = map.getByRole('button', { name: /Settings/ }).first();
  await expect(symbol).toBeVisible();
  const world = map.locator('.code-map-world');
  const before = await world.getAttribute('style');
  await map.getByRole('button', { name: 'Zoom in' }).click();
  await expect(world).not.toHaveAttribute('style', before!);
  const stage = map.locator('.code-map-stage');
  const zoomBeforeWheel = await map.getByLabel('Zoom level').textContent();
  await stage.hover({ position: { x: 30, y: 30 } });
  await page.mouse.wheel(0, -180);
  await expect(map.getByLabel('Zoom level')).not.toHaveText(zoomBeforeWheel!);
  await map.getByRole('button', { name: 'Fit', exact: true }).click();
  const fits = await stage.evaluate((element) => {
    const world = element.querySelector('.code-map-world')!.getBoundingClientRect();
    const viewport = element.getBoundingClientRect();
    return (
      world.left >= viewport.left - 1 &&
      world.right <= viewport.right + 1 &&
      world.top >= viewport.top - 1 &&
      world.bottom <= viewport.bottom + 1
    );
  });
  expect(fits).toBe(true);
  await map.getByRole('button', { name: 'Zoom in' }).click();
  await symbol.click();
  await expect(page.locator('.monaco-editor').first()).toContainText('Settings');
  await map.getByRole('button', { name: 'Explore callers & callees' }).click();
  await expect(map.locator('.code-map-building')).toHaveCount(1);
  await map
    .getByRole('toolbar', { name: 'Map controls' })
    .getByRole('button', { name: 'Overview' })
    .click();
  await expect(map.locator('.code-map-building')).toHaveCount(overviewCount);
  await expect
    .poll(async () =>
      stage.evaluate((element) => {
        const world = element.querySelector('.code-map-world')!.getBoundingClientRect();
        const viewport = element.getBoundingClientRect();
        return world.right <= viewport.right + 1 && world.bottom <= viewport.bottom + 1;
      })
    )
    .toBe(true);
});

test('code map includes symbols past the old overview limit', async ({ page }) => {
  const manyFiles = {
    'many.c': Array.from({ length: 135 }, (_, i) => `int symbol${i}(void) { return ${i}; }`).join(
      '\n'
    ),
  };
  const many = await entityIndex(manyFiles);
  try {
    await routeCorpusRepository({
      page,
      owner: 'littlekernel',
      repo: 'lk',
      manifest: { tree: [{ name: 'many.c', type: 'f' }] },
      files: manyFiles,
    });
    await routeEntityIndex(page, many);
    const indexBlockRequests: string[] = [];
    await page.route('**/engine/blocks/**', async (route) => {
      indexBlockRequests.push(route.request().url());
      await route.fallback();
    });
    await page.goto('/littlekernel/lk');
    await page.getByRole('button', { name: 'Code map', exact: true }).click();
    const map = page.getByRole('region', { name: 'Code map' });
    const nodes = map.locator('.code-map-building');
    await expect(nodes.first()).toBeVisible();
    expect(indexBlockRequests).toEqual([]);
    const initial = await nodes.allTextContents();
    expect(initial.length).toBeLessThan(135);
    const stage = map.locator('.code-map-stage');
    const bounds = await stage.boundingBox();
    expect(bounds).not.toBeNull();
    await page.mouse.move(bounds!.x + bounds!.width - 10, bounds!.y + bounds!.height - 10);
    await page.mouse.down();
    await page.mouse.move(bounds!.x + bounds!.width - 10, bounds!.y + 10, { steps: 4 });
    await page.mouse.up();
    await expect
      .poll(async () => JSON.stringify(await nodes.allTextContents()))
      .not.toBe(JSON.stringify(initial));
    expect(indexBlockRequests).toEqual([]);
  } finally {
    many.close();
  }
});

test('precomputed code map starts at the selected file and loads other areas on demand', async ({
  page,
}) => {
  await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: {
      tree: [
        { name: 'main.c', type: 'f' },
        { name: 'other.c', type: 'f' },
        { name: 'model.cpp', type: 'f' },
      ],
    },
    files,
  });
  await routeEntityIndex(page, fixture);
  const requested: string[] = [];
  const paths = [
    'main.c',
    'other.c',
    'model.cpp',
    'three.c',
    'four.c',
    'five.c',
    'six.c',
    'seven.c',
  ];
  await page.route('**/engine/code-map/**', async (route) => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1)!;
    if (name === 'manifest.json') {
      return route.fulfill({
        json: {
          version: 2,
          signature: fixture.manifest.signature,
          width: 21500,
          height: 200,
          chunks: paths.map((filePath, index) => ({
            file: `${index}.json`,
            paths: [filePath],
            bounds: { left: index * 3000 + 24, top: 24, right: index * 3000 + 244, bottom: 102 },
          })),
        },
        headers: { 'access-control-allow-origin': '*' },
      });
    }
    requested.push(name);
    const index = Number(name.replace('.json', ''));
    return route.fulfill({
      json: {
        nodes: [
          {
            id: `${index}`,
            name: `mapped${index}`,
            kind: 'function',
            path: paths[index],
            line: 1,
            signature: '',
            language: '',
            x: index * 3000 + 24,
            y: 24,
          },
        ],
        edges: [],
      },
      headers: { 'access-control-allow-origin': '*' },
    });
  });
  await page.goto('/littlekernel/lk');
  await page.getByText('main.c', { exact: true }).first().click();
  await expect(page.locator('.monaco-editor').first()).toContainText('entry', { timeout: 15000 });
  await page.getByText('other.c', { exact: true }).first().click();
  await expect(page.locator('.monaco-editor').first()).toContainText('other_entry');
  await page.getByRole('button', { name: 'Code map', exact: true }).click();
  const map = page.getByRole('region', { name: 'Code map' });
  await expect(map.locator('.code-map-building').filter({ hasText: 'mapped1' })).toBeVisible();
  expect(requested).toEqual(['1.json']);
  await map.getByRole('button', { name: 'Fit', exact: true }).click();
  await expect.poll(() => requested.length).toBe(6);
  expect(requested).toContain('2.json');
  expect(requested).not.toContain('0.json');
  expect(requested).not.toContain('7.json');
  const stage = map.locator('.code-map-stage');
  const bounds = await stage.boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.move(bounds!.x + 20, bounds!.y + 120);
  await page.mouse.down();
  await page.mouse.move(bounds!.x + 220, bounds!.y + 120, { steps: 4 });
  await page.mouse.up();
  await expect.poll(() => requested).toContain('0.json');
});

test('focused connections load their map chunks without querying an index', async ({ page }) => {
  await routeCorpusRepository({
    page,
    owner: 'littlekernel',
    repo: 'lk',
    manifest: {
      tree: [
        { name: 'main.c', type: 'f' },
        { name: 'other.c', type: 'f' },
      ],
    },
    files,
  });
  const requests: string[] = [];
  await page.route('**/engine/**', async (route) => {
    const pathname = new URL(route.request().url()).pathname;
    requests.push(pathname);
    const file = pathname.split('/').at(-1)!;
    const headers = { 'access-control-allow-origin': '*' };
    if (pathname.endsWith('/code-map/manifest.json'))
      return route.fulfill({
        json: {
          version: 2,
          signature: 'snapshot',
          width: 3300,
          height: 150,
          chunks: [0, 1].map((index) => ({
            file: `${index}.json`,
            paths: [index ? 'other.c' : 'main.c'],
            bounds: { left: index * 3000 + 24, top: 24, right: index * 3000 + 244, bottom: 102 },
          })),
        },
        headers,
      });
    if (pathname.includes('/code-map/')) {
      const index = Number.parseInt(file, 10);
      return route.fulfill({
        json: {
          nodes: [
            {
              id: `${index}`,
              name: `mapped${index}`,
              kind: 'function',
              path: index ? 'other.c' : 'main.c',
              line: 1,
              signature: '',
              language: '',
              x: index * 3000 + 24,
              y: 24,
            },
          ],
          edges: index
            ? []
            : [
                {
                  id: '0:1',
                  source: '0',
                  target: '1',
                  sites: [{ path: 'main.c', line: 1, evidence: 'call' }],
                  points: [
                    { x: 134, y: 63 },
                    { x: 3134, y: 63 },
                  ],
                },
              ],
          neighbors: { [String(index)]: [{ id: String(1 - index), file: `${1 - index}.json` }] },
        },
        headers,
      });
    }
    return route.fulfill({ status: 404, headers });
  });
  await page.goto('/littlekernel/lk');
  await page.getByRole('button', { name: 'Code map', exact: true }).click();
  const map = page.getByRole('region', { name: 'Code map' });
  await map.getByRole('button', { name: /mapped0/ }).click();
  expect(requests.some((path) => path.endsWith('/code-map/1.json'))).toBe(false);
  await expect(page.locator('.monaco-editor').first()).toContainText('entry');
  requests.length = 0;
  await map.getByRole('button', { name: 'Explore callers & callees' }).click();
  await expect(map.locator('.code-map-building')).toHaveCount(2);
  await expect(map.locator('path[data-source="0"][data-target="1"]')).toHaveCount(1);
  expect(requests.some((path) => path.endsWith('/code-map/1.json'))).toBe(true);
  expect(requests.every((path) => path.includes('/engine/code-map/'))).toBe(true);
});
