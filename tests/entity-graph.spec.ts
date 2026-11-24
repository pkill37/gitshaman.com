import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { entityIndex, routeEntityIndex } from './helpers/entity-index';
import { routeCorpusRepository } from './helpers/corpus-routing';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';

const files = {
  'main.c':
    'int helper(void) { return 1; }\nint entry(void) { return helper(); }\nstruct Settings { int enabled; };\nint unrelated(void) { return 2; }\n',
  'other.c': 'int helper(void) { return 2; }\nint other_entry(void) { return helper(); }\n',
};
let fixture: Awaited<ReturnType<typeof entityIndex>>;
test.beforeAll(async () => {
  fixture = await entityIndex(files);
});
test.afterAll(() => fixture?.close());

test('Entities draws indexed symbols and only confirmed directed relationships, then opens cited source', async ({
  page,
}, testInfo) => {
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
  const region = page.getByRole('region', { name: 'Entity relationships' });
  await expect(region.getByRole('img', { name: 'Entity relationship graph' })).toBeVisible();
  await expect(region.locator('.entity-graph-node')).toHaveCount(6);
  await expect(region.locator('.entity-graph-edge')).toHaveCount(2);
  const entry = region.getByRole('button', { name: 'entry, function, main.c:2', exact: true });
  const helper = region.getByRole('button', { name: 'helper, function, main.c:1', exact: true });
  const otherHelper = region.getByRole('button', {
    name: 'helper, function, other.c:1',
    exact: true,
  });
  const source = await entry.getAttribute('data-entity-id'),
    target = await helper.getAttribute('data-entity-id');
  await expect(
    region.locator(`.entity-graph-edge[data-source="${source}"][data-target="${target}"]`)
  ).toHaveCount(1);
  await expect(
    region.locator(
      `.entity-graph-edge[data-source="${source}"][data-target="${await otherHelper.getAttribute('data-entity-id')}"]`
    )
  ).toHaveCount(0);
  expect(requests.all.some((url) => url.endsWith('/code-index.sqlite'))).toBe(false);
  expect(requests.all.some((url) => url.endsWith('/main.c'))).toBe(false);
  await entry.click();
  const inspector = region.getByRole('complementary', { name: 'Selected entity' });
  await expect(
    inspector.getByRole('list', { name: 'Selected entity relationships' })
  ).toContainText('Calls helper');
  await page.screenshot({ path: `/tmp/gitshaman-entity-graph-${testInfo.project.name}.png` });
  await inspector.getByRole('button', { name: 'Explore connections' }).click();
  await expect(region.locator('.entity-graph-node')).toHaveCount(2);
  await expect(region.locator('.entity-graph-edge')).toHaveCount(1);
  await region.getByRole('button', { name: 'Overview', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('unrelated');
  await expect(region.locator('.entity-graph-node')).toHaveCount(1);
  await expect(region.locator('.entity-graph-edge')).toHaveCount(0);
  await region.getByRole('button', { name: 'unrelated, function, main.c:4', exact: true }).click();
  await inspector.getByRole('button', { name: 'Open source', exact: true }).click();
  await expect(page.locator('.monaco-editor').first()).toContainText('unrelated');
  expect(errors).toEqual([]);
});

test('older SQLite indexes retain distinct symbol nodes without converting file relationships into symbol edges', async ({
  page,
}) => {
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
  const region = page.getByRole('region', { name: 'Entity relationships' });
  await expect(region.locator('.entity-graph-node').first()).toBeVisible();
  await expect(region.locator('.entity-graph-edge')).toHaveCount(0);
  await expect(region).toContainText('without confirmed symbol relationships');
  await page.getByRole('searchbox', { name: 'Search entities' }).fill('helper');
  await expect(region.locator('.entity-graph-node')).toHaveCount(2);
});
