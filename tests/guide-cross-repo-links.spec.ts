import { expect, test } from '@playwright/test';
import { marked } from 'marked';
import { createRepoMarkdownRenderer } from '../src/lib/markdown-renderer';

test('cross-repository code links render one colored tag', async ({ page }) => {
  await page.goto('/cpython/');
  for (const symbol of ['pthread_create', 'kernel_clone']) {
    const link = page
      .locator(`[data-guide-markdown]:visible a[data-repo-owner][data-search-pattern="${symbol}"]`)
      .first();
    await expect(link).toBeVisible({ timeout: 60000 });
    await expect(link).toHaveClass('inline-code-link');
    await expect(link.locator('a')).toHaveCount(0);
    await expect(link.locator('.external-repo-reference-icon')).toHaveCount(1);
    const code = link.locator('code');
    await expect(code).toHaveCSS('border-top-width', '0px');
    await expect(code).toHaveCSS('background-image', 'none');
    await expect(code).toHaveCSS('box-shadow', 'none');
    expect(await code.evaluate((element) => getComputedStyle(element).color)).toBe(
      await link.evaluate((element) => getComputedStyle(element).color)
    );
  }
});

test('guide and preview styles render local, remote, mixed and emphasized code links as single tags', async ({
  page,
}) => {
  const markdown = [
    '[`read` wrapper](repo:bminor/glibc/sysdeps/unix/sysv/linux/read.c:__libc_read)',
    '[**`__libc_malloc`**](malloc/malloc.c:__libc_malloc)',
    '[call `malloc` here](malloc/malloc.c:__libc_malloc)',
    '[`repo:torvalds/linux/kernel/fork.c:kernel_clone`](repo:torvalds/linux/kernel/fork.c:kernel_clone)',
    '[`manual`](https://example.com)',
    '[`threads`](#threads)',
    '`malloc/malloc.c`',
    '`malloc`',
  ].join('\n\n');
  const html = marked.parse(markdown, {
    renderer: createRepoMarkdownRenderer(),
  }) as string;
  await page.goto('/');
  await page.evaluate((html) => {
    for (const attribute of ['data-guide-markdown', 'data-markdown-preview']) {
      const wrapper = document.createElement('section');
      wrapper.setAttribute(attribute, '');
      wrapper.setAttribute('data-link-audit', '');
      wrapper.innerHTML = html;
      document.body.append(wrapper);
    }
  }, html);
  const wrappers = page.locator('[data-link-audit]');
  for (const wrapper of await wrappers.all()) {
    await expect(wrapper.locator('a')).toHaveCount(6);
    await expect(wrapper.locator('a code').filter({ hasText: 'malloc/malloc.c' })).toHaveCount(0);
    for (const link of await wrapper.locator('a').all()) {
      await expect(link).toHaveClass('inline-code-link');
      await expect(link.locator('a')).toHaveCount(0);
      const code = link.locator('code');
      await expect(code).toHaveCSS('border-top-width', '0px');
      await expect(code).toHaveCSS('background-image', 'none');
      await expect(code).toHaveCSS('box-shadow', 'none');
      expect(await code.evaluate((element) => getComputedStyle(element).color)).toBe(
        await link.evaluate((element) => getComputedStyle(element).color)
      );
    }
    await expect(wrapper.locator('.external-repo-reference-icon')).toHaveCount(2);
  }
});

test('exploration graph keeps unique repositories, evidence and saved workspaces', async ({
  page,
}) => {
  test.setTimeout(120000);
  await page.route('**/repos/**', (route) => route.abort());
  await page.goto('/cpython/');
  const graphTab = page
    .getByRole('navigation', { name: 'Right sidebar panels' })
    .getByRole('button', { name: 'Exploration Graph', exact: true });
  await graphTab.click();
  const graph = page.getByRole('navigation', { name: 'Exploration Graph' });
  await expect(graph).toBeVisible({ timeout: 60000 });
  const python = graph.locator('[data-node-id="python/cpython"]');
  const glibc = graph.locator('[data-node-id="bminor/glibc"]');
  await expect(python).toHaveAttribute('data-current', 'true');
  await expect(python).toHaveAttribute('data-explored', 'true');
  await expect(glibc).not.toHaveAttribute('data-explored');
  const count = await graph.locator('[data-node-id]').count();
  expect(count).toBeGreaterThan(25);
  await expect(
    graph.locator(
      'polyline[data-source="apple-oss-distributions/xnu"][data-target="lineageos/android"]'
    )
  ).toHaveCount(0);
  await expect(
    graph.locator('polyline[data-source="bminor/glibc"][data-target="torvalds/linux"]')
  ).toHaveCount(0);
  await page
    .getByRole('navigation', { name: 'Right sidebar panels' })
    .getByRole('button', { name: 'Guide', exact: true })
    .click();
  const link = page
    .locator(
      '[data-guide-markdown]:visible a[data-repo-owner][data-search-pattern="pthread_create"]'
    )
    .first();
  await expect(link).toBeVisible({ timeout: 60000 });
  await link.click();
  await expect(page).toHaveURL(/\/gnu-c-library\/\?/);
  await graphTab.click();
  await expect(glibc).toHaveAttribute('data-explored', 'true');
  await expect(graph.locator('[data-node-id]')).toHaveCount(count);
  expect(new URL(page.url()).searchParams.get('file')).toBe('nptl/pthread_create.c');
  await page.reload();
  await expect(glibc).toHaveAttribute('data-current', 'true');
  await python.locator('a').click();
  await expect(page).toHaveURL(/\/cpython\//);
  await expect(graph.locator('.exploration-toolbar')).toContainText('2 explored');
  await glibc.locator('a').click();
  await expect(page).toHaveURL(/\/gnu-c-library\/\?/);
  expect(new URL(page.url()).searchParams.get('file')).toBe('nptl/pthread_create.c');
  await graph.getByRole('button', { name: 'Zoom in' }).click();
  await graph.getByRole('button', { name: 'Fit', exact: true }).click();
  await graph.getByRole('button', { name: 'Current', exact: true }).click();
  await graph
    .getByRole('button', {
      name: 'microsoft/typescript-go includes submodule microsoft/typescript; show evidence',
      exact: true,
    })
    .click();
  const evidence = graph.locator('.exploration-evidence');
  await expect(evidence).toContainText(
    'path = _submodules/TypeScript; url = https://github.com/microsoft/TypeScript.git; branch = tsgo-port'
  );
  await expect(evidence).toContainText('Declared dependency');
  await expect(evidence.locator('a')).toHaveAttribute(
    'href',
    /github.com\/microsoft\/typescript-go\/blob\/[^/]+\/\.gitmodules/
  );
  await evidence.getByRole('button', { name: 'Close relationship evidence' }).click();
  const external = graph.locator('[data-node-id="microsoft/typescript"] a');
  await expect(external).toHaveAttribute('target', '_blank');
  await expect(external).toHaveAttribute('href', 'https://github.com/microsoft/TypeScript');
  await python.getByRole('button', { name: 'Remove python/cpython from exploration' }).click();
  await expect(python).not.toHaveAttribute('data-explored');
  await expect(graph.locator('[data-node-id]')).toHaveCount(count);
  await glibc.getByRole('button', { name: 'Remove bminor/glibc from exploration' }).click();
  await page.evaluate(() => {
    const url = new URL(location.href);
    url.searchParams.set('line', '3');
    window.history.pushState(null, '', url);
  });
  await expect(glibc).not.toHaveAttribute('data-explored');
  await expect(graph.locator('.exploration-toolbar')).toContainText('0 explored');
});

test('exploration graph migrates chronological history without invented edges', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      'gitshaman:repository-history:v1',
      JSON.stringify([
        {
          id: 'first',
          owner: 'python',
          repo: 'cpython',
          file: 'first.c',
          branch: 'v3.14.0',
          href: '/cpython/?file=first.c',
        },
        {
          id: 'linux',
          owner: 'torvalds',
          repo: 'linux',
          file: '',
          branch: 'v6.1',
          href: '/linux-kernel/',
        },
        {
          id: 'last',
          owner: 'python',
          repo: 'cpython',
          file: 'last.c',
          branch: 'v3.14.0',
          href: '/cpython/?file=last.c',
        },
      ])
    )
  );
  await page.route('**/repos/**', (route) => route.abort());
  await page.goto('/gnu-c-library/');
  const graphTab = page
    .getByRole('navigation', { name: 'Right sidebar panels' })
    .getByRole('button', { name: 'Exploration Graph', exact: true });
  await graphTab.click();
  const graph = page.getByRole('navigation', { name: 'Exploration Graph' });
  await expect(graph.locator('.exploration-toolbar')).toContainText('3 explored');
  await expect(graph.locator('[data-node-id="python/cpython"] a')).toHaveAttribute(
    'href',
    /file=last.c/
  );
  await expect(
    graph.locator('polyline[data-source="python/cpython"][data-target="torvalds/linux"]')
  ).toHaveCount(0);
  await graph.locator('.exploration-viewport').focus();
  await page.keyboard.press('ArrowDown');
  await expect(graph.locator('.exploration-viewport')).toBeFocused();
  const data = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('gitshaman:repository-history:v2')!)
  );
  expect(data).toHaveLength(3);
});

test('exploration graph works when browser storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    const read = Storage.prototype.getItem;
    const write = Storage.prototype.setItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith('gitshaman:repository-history:'))
        throw new Error('History storage blocked');
      return read.call(this, key);
    };
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('gitshaman:repository-history:'))
        throw new Error('History storage blocked');
      return write.call(this, key, value);
    };
  });
  await page.route('**/repos/**', (route) => route.abort());
  await page.goto('/cpython/');
  const graphTab = page
    .getByRole('navigation', { name: 'Right sidebar panels' })
    .getByRole('button', { name: 'Exploration Graph', exact: true });
  await graphTab.click();
  const graph = page.getByRole('navigation', { name: 'Exploration Graph' });
  await expect(graph.locator('[data-node-id="python/cpython"]')).toHaveAttribute(
    'data-explored',
    'true'
  );
  await graph.getByRole('button', { name: 'Remove python/cpython from exploration' }).click();
  await expect(graph.locator('.exploration-toolbar')).toContainText('0 explored');
});
