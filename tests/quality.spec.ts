import { test, expect } from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import { routeCorpusRepository } from './helpers/corpus-routing';

/**
 * Quality and Accessibility Tests
 * Checks for accessibility issues, broken links, and code quality
 */
test.describe('Quality Checks', { tag: '@a11y' }, () => {
  test('homepage has no accessibility violations', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const accessibilityScanResults = await new AxeBuilder({ page }).analyze();
    expect(accessibilityScanResults.violations).toEqual([]);
  });

  test('repository page has no accessibility violations', async ({ page }) => {
    // Keep the accessibility scan independent of downloaded or hosted corpus data.
    await routeCorpusRepository({
      page,
      owner: 'torvalds',
      repo: 'linux',
      manifest: {
        tree: [
          { name: 'Makefile', type: 'f' },
          { name: 'init', type: 'd', children: [{ name: 'main.c', type: 'f' }] },
        ],
      },
    });
    await page.goto('/linux-kernel', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('region', { name: 'Repository file tree' })).toContainText(
      'Makefile'
    );
    await expect(page.getByRole('tabpanel', { name: 'The Kernel Is Not a Process' })).toBeVisible();
    // color-contrast is disabled: the dark VS Code-like UI intentionally uses
    // low-contrast muted labels (same design trade-off as VS Code's own dark theme)
    const accessibilityScanResults = await new AxeBuilder({ page })
      .disableRules(['color-contrast'])
      .analyze();
    expect(accessibilityScanResults.violations).toEqual([]);
  });

  test('guide links and status bar share repository accents', async ({ page }) => {
    await page.goto('/cpython', { waitUntil: 'domcontentloaded' });
    const workspace = page.getByRole('main');
    await expect(workspace.locator('[data-guide-markdown]').first()).toBeVisible({
      timeout: 30000,
    });
    await expect(page.getByRole('button', { name: 'Share', exact: true })).toHaveCount(0);

    const localLink = workspace.locator('[data-guide-markdown] a[data-repo-path]').first();
    await expect(localLink).toBeVisible();
    await expect
      .poll(() => localLink.evaluate((element) => getComputedStyle(element).color))
      .toBe('rgb(245, 158, 11)');

    const glibcLink = workspace.locator(
      '[data-guide-markdown] a[data-repo-owner="bminor"][data-repo-name="glibc"]'
    );
    await expect(glibcLink.first()).toBeVisible();
    await expect
      .poll(() => glibcLink.first().evaluate((element) => getComputedStyle(element).color))
      .toBe('rgb(220, 38, 38)');

    await expect
      .poll(() =>
        workspace
          .getByRole('region', { name: 'Workspace status bar' })
          .evaluate((element) => getComputedStyle(element).backgroundColor)
      )
      .toBe('rgb(245, 158, 11)');
  });

  test('all internal links are valid', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const hrefs = await page.$$eval('main a[href^="/"]', (links) =>
      links.map((link) => link.getAttribute('href'))
    );
    const brokenLinks: string[] = [];

    for (const href of hrefs) {
      if (href && !href.startsWith('#')) {
        const response = await page.request.get(href);
        if (response.status() >= 400) {
          brokenLinks.push(href);
        }
      }
    }

    expect(brokenLinks).toEqual([]);
  });

  test('has no broken images', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const imageSources = await page.$$eval('main img', (images) =>
      images.map((img) => img.getAttribute('src'))
    );
    const brokenImages: string[] = [];

    for (const src of imageSources) {
      if (src && !src.startsWith('data:') && !src.startsWith('http')) {
        const response = await page.request.get(src);
        if (response.status() >= 400) {
          brokenImages.push(src);
        }
      }
    }

    expect(brokenImages).toEqual([]);
  });

  test('curated repositories are reachable through keyboard navigation', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const repositoryLink = page.getByRole('main').getByRole('link').first();
    const precedingLink = page.getByRole('banner').getByRole('link', { name: 'Star on GitHub' });
    await precedingLink.focus();
    await page.keyboard.press('Tab');
    await expect(repositoryLink).toBeFocused();
    await page.keyboard.press('Shift+Tab');
    await expect(precedingLink).toBeFocused();
  });

  test('has no console errors', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        errors.push(msg.text());
      }
    });

    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.getByRole('main')).toBeVisible();
    expect(errors).toEqual([]);
  });
});
