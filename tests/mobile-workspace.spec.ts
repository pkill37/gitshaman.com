import { expect, test } from '@playwright/test';
import { routeCorpusRepository } from './helpers/corpus-routing';

test('mobile workspace keeps Guide, file navigation, and cross-repository links usable @mobile', async ({
  page,
}) => {
  test.setTimeout(60000);
  await page.addInitScript(() => {
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = 'nextjs-portal { display: none !important; }';
      document.head.append(style);
    });
  });
  await routeCorpusRepository({
    page,
    owner: 'python',
    repo: 'cpython',
    manifest: { tree: [{ name: 'main.c', type: 'f' }] },
    files: { 'main.c': 'int mobile_workspace = 1;\n' },
  });
  await routeCorpusRepository({
    page,
    owner: 'bminor',
    repo: 'glibc',
    manifest: {
      tree: [{ name: 'nptl', type: 'd', children: [{ name: 'pthread_create.c', type: 'f' }] }],
    },
    files: { 'nptl/pthread_create.c': 'int pthread_create(void) { return 0; }\n' },
  });
  await page.goto('/cpython/');
  await expect(page.getByRole('region', { name: 'Workspace status bar' })).toBeVisible();
  const rail = page.getByRole('navigation', { name: 'Right sidebar panels' });
  const guideTab = rail.getByRole('button', { name: 'Guide', exact: true });
  await expect(rail.getByRole('button')).toHaveCount(2);
  await expect(rail.getByRole('button', { name: 'Code map', exact: true })).toBeVisible();
  await expect(guideTab).toBeVisible();
  const workspace = page.getByRole('main');
  const guide = workspace.locator('.repository-guide-sidebar');
  await expect(guide).toBeVisible();
  await expect
    .poll(async () => Math.round((await guide.boundingBox())!.width))
    .toBe(page.viewportSize()!.width);

  await page.getByRole('button', { name: 'File editor', exact: true }).click();
  await expect(guide).toBeHidden();
  await expect(page.getByRole('region', { name: 'Repository file tree' })).toBeVisible();
  await guideTab.click();
  await expect(guide).toBeVisible();
  await workspace
    .locator(
      '[data-guide-markdown]:visible a[data-repo-owner][data-search-pattern="pthread_create"]'
    )
    .first()
    .click();
  await expect(page).toHaveURL(/\/gnu-c-library\/\?/);
  await expect(guide).toBeHidden();
  await expect(workspace.locator('.monaco-editor').first()).toContainText('pthread_create');
  await guideTab.click();
  await expect(guide).toBeVisible();
  await guideTab.click();
  await expect(guide).toBeHidden();
  await page.reload();
  await expect(guideTab).toHaveAttribute('aria-expanded', 'false');
  await guideTab.focus();
  await guideTab.press('Enter');
  await expect(guide).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true
  );
});
