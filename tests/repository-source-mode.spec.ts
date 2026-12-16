import { entityIndex, routeEntityIndex } from './helpers/entity-index';
import { expect, test } from '@playwright/test';
import { routeCorpusRepository } from './helpers/corpus-routing';
import { openFileFromTree } from './helpers/page-actions';

const OWNER = 'littlekernel';
const REPO = 'lk';
const FILE = 'top/main.c';
const LEGACY_KEY = 'repository-workspace-explorer-corpus-source-mode';
const MANIFEST = { tree: [{ name: 'top', type: 'd', children: [{ name: 'main.c', type: 'f' }] }] };
const LOCAL = 'struct local_entity_marker { int value; };\n';
const REMOTE = 'struct r2_entity_marker { int value; };\n';

async function setup(page: import('@playwright/test').Page, available = true) {
  return routeCorpusRepository({
    page,
    owner: OWNER,
    repo: REPO,
    localManifest: MANIFEST,
    ...(available ? { r2Manifest: MANIFEST } : {}),
    localFiles: { [FILE]: LOCAL },
    r2Files: { [FILE]: REMOTE },
  });
}

test('prefers R2, ignores the old storage preference, and has no storage control', async ({
  page,
}) => {
  const requests = await setup(page);
  await page.addInitScript((key) => localStorage.setItem(key, 'local-filesystem'), LEGACY_KEY);
  await page.goto('/littlekernel/lk');
  await expect(page.getByRole('combobox', { name: 'Storage source' })).toHaveCount(0);
  await openFileFromTree(page, FILE);
  await expect(page.getByRole('code').getByText('r2_entity_marker')).toBeVisible();
  expect(requests.local).toEqual([]);
  expect(requests.r2.some((url) => url.endsWith(`/${FILE}`))).toBe(true);
  await page.reload();
  await page.getByTitle(FILE, { exact: true }).click();
  await expect(page.getByRole('code').getByText('r2_entity_marker')).toBeVisible();
});

test('falls back to local when the R2 repository is unavailable', async ({ page }) => {
  const requests = await setup(page, false);
  await page.addInitScript((key) => localStorage.setItem(key, 'r2-bucket'), LEGACY_KEY);
  await page.goto('/littlekernel/lk');
  await openFileFromTree(page, FILE);
  await expect(page.getByRole('code').getByText('local_entity_marker')).toBeVisible();
  await expect(page.getByRole('combobox', { name: 'Storage source' })).toHaveCount(0);
  expect(requests.local.some((url) => url.endsWith(`/${FILE}`))).toBe(true);
  expect(requests.r2.some((url) => url.endsWith(`/${FILE}`))).toBe(false);
});

test('falls back to local when the R2 origin cannot be reached', async ({ page }) => {
  await setup(page);
  await page.route(
    'https://pub-fed8a8778c5340c9a70aec8e22b8296d.r2.dev/repos/littlekernel/lk/**',
    (route) => route.abort('failed')
  );
  await page.goto('/littlekernel/lk');
  await openFileFromTree(page, FILE);
  await expect(page.getByRole('code').getByText('local_entity_marker')).toBeVisible();
});

for (const available of [true, false]) {
  test(`entities use the automatically selected ${available ? 'R2' : 'local'} source`, async ({
    page,
  }) => {
    await setup(page, available);
    const local = await entityIndex({ [FILE]: LOCAL });
    const remote = await entityIndex({ [FILE]: REMOTE });
    try {
      await routeEntityIndex(page, local, remote);
      await page.goto('/littlekernel/lk');
      await page.getByRole('button', { name: 'Entities', exact: true }).click();
      await expect(
        page.getByText(available ? 'r2_entity_marker' : 'local_entity_marker')
      ).toBeVisible({ timeout: 30000 });
      await expect(
        page.getByText(available ? 'local_entity_marker' : 'r2_entity_marker')
      ).not.toBeVisible();
    } finally {
      local.close();
      remote.close();
    }
  });
}
