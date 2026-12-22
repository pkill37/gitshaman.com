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
  await expect(region).toContainText('No structs, classes, or types match this query.');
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
});
