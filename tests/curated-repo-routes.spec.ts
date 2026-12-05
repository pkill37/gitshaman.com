import { readFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import { routeCorpusRepository } from './helpers/corpus-routing';

import { CURATED_REPOS } from '@/lib/curated-repos';

test('GCC exposes its pinned guide and compiler entry point', async ({ page }) => {
  const gcc = CURATED_REPOS.find((repo) => repo.slug === 'gcc-compiler');
  if (!gcc) throw new Error('Missing curated GCC repository');

  // Mock both corpus sources so automatic storage selection does not depend on
  // downloaded files, deployed R2 objects, or GitHub availability.
  const requests = await routeCorpusRepository({
    page,
    owner: gcc.owner,
    repo: gcc.repo,
    manifest: {
      tree: [{ name: 'gcc', type: 'd', children: [{ name: 'main.cc', type: 'f' }] }],
    },
    files: {
      'gcc/main.cc': await readFile(
        new URL('./fixtures/gcc-15.2.0-main.cc', import.meta.url),
        'utf8'
      ),
    },
  });

  await page.goto('/gcc-compiler?file=gcc/main.cc&line=34');
  await expect(page.locator('[data-guide-markdown]').first()).toContainText(
    'The program named gcc is a driver.',
    { timeout: 30000 }
  );
  await expect(
    page.getByRole('code').getByText('main (int argc, char **argv)', { exact: true })
  ).toBeVisible({
    timeout: 30000,
  });
  expect(requests.all).toContainEqual(
    expect.stringContaining(`/repos/${gcc.owner}/${gcc.repo}/${gcc.revision}/gcc/main.cc`)
  );
});
