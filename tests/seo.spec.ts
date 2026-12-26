import { test, expect } from '@playwright/test';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import { CURATED_TEST_REPOS } from './helpers/curated-repos';

function expectUrlPath(url: string | null, path: string): void {
  expect(url).toBeTruthy();
  expect(new URL(url!).pathname).toBe(path);
}

/**
 * SEO Tests
 * Validates meta tags, structured data, robots.txt, sitemap, etc.
 */
test.describe('SEO Checks', () => {
  test('homepage has required meta tags', async ({ page }) => {
    const response = await page.goto('/', { waitUntil: 'domcontentloaded' });
    expect(response?.status()).toBe(200);

    // Check for title
    const title = await page.title();
    expect(title).toBeTruthy();
    expect(title).toBe('GitShaman: Semantic Code Intelligence');
    expect(title.length).toBeGreaterThan(10);
    expect(title.length).toBeLessThan(60);

    // Check for meta description
    const description = await page.locator('meta[name="description"]').getAttribute('content');
    expect(description).toBeTruthy();
    expect(description).toContain('indexed files');
    expect(description).toContain('curated guides');
    expect(description?.length).toBeGreaterThan(50);
    expect(description?.length).toBeLessThan(160);

    // Check for viewport meta tag
    const viewport = await page.locator('meta[name="viewport"]').getAttribute('content');
    expect(viewport).toBeTruthy();

    // Check for charset
    const charset = await page.locator('meta[charset]').getAttribute('charset');
    expect(charset).toBe('utf-8');
  });

  test('repository pages have proper meta tags', async ({ page }) => {
    await page.goto('/linux-kernel', { waitUntil: 'domcontentloaded' });

    const title = await page.title();
    expect(title).toBeTruthy();
    expect(title).toBe('Linux | gitshaman.com');

    const description = await page.locator('meta[name="description"]').getAttribute('content');
    expect(description).toContain('Linux kernel source code');

    const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    expectUrlPath(canonical, '/linux-kernel/');

    const ogTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
    const twitterTitle = await page.locator('meta[name="twitter:title"]').getAttribute('content');
    expect(ogTitle).toBe(title);
    expect(twitterTitle).toBe(title);
  });

  test('repository pages expose useful content without JavaScript', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/linux-kernel', { waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('heading', { level: 1 })).toContainText('Linux source explorer');
    await expect(page.locator('body')).toContainText('kernel architecture');
    await context.close();
  });

  test('homepage exposes curated repositories without JavaScript', async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Curated repository guides');
    for (const name of ['OS kernels', 'Android', 'Firmware', 'Languages & compilers']) {
      await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    }
    for (const { slug } of CURATED_TEST_REPOS) {
      await expect(page.getByRole('main').locator(`a[href="/${slug}/"]`)).toBeVisible();
    }
    await context.close();
  });

  test('has Open Graph meta tags', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const ogTitle = await page.locator('meta[property="og:title"]').getAttribute('content');
    const ogDescription = await page
      .locator('meta[property="og:description"]')
      .getAttribute('content');
    const ogType = await page.locator('meta[property="og:type"]').getAttribute('content');

    expect(ogTitle).toBeTruthy();
    expect(ogDescription).toBeTruthy();
    expect(ogType).toBeTruthy();

    const imageUrl = await page.locator('meta[property="og:image"]').getAttribute('content');
    expect(imageUrl).toBeTruthy();
    const parsedImageUrl = new URL(imageUrl!);
    const imageResponse = await page.request.get(
      `${parsedImageUrl.pathname}${parsedImageUrl.search}`
    );
    expect(imageResponse.ok()).toBe(true);
    const imageBytes = await imageResponse.body();
    expect([...imageBytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  });

  test('has Twitter Card meta tags', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const twitterCard = await page.locator('meta[name="twitter:card"]').getAttribute('content');
    const twitterTitle = await page.locator('meta[name="twitter:title"]').getAttribute('content');

    expect(twitterCard).toBeTruthy();
    expect(twitterTitle).toBeTruthy();
  });

  test('robots.txt is properly formatted', async ({ page }) => {
    await page.goto('/robots.txt', { waitUntil: 'domcontentloaded' });
    const content = await page.textContent('body');

    expect(content?.toLowerCase()).toContain('user-agent');
    expect(content).toContain('Allow:');
    expect(content).toContain('Sitemap:');
  });

  test('sitemap.xml is valid', async ({ request }) => {
    const response = await request.get('/sitemap.xml');
    expect(response.ok()).toBe(true);
    const content = await response.text();

    expect(content).toContain('urlset');
    expect(content).not.toContain('sitemapindex');
    expect(content).not.toContain('/file/');
    expect(content.match(/<loc>/g)).toHaveLength(CURATED_REPOS.length + 1);
    expect(content).toContain('xmlns');
    expect(content).toContain('url');
    expect(content).toContain('loc');
  });

  test('sitemap contains all repository pages', async ({ request }) => {
    const response = await request.get('/sitemap.xml');
    expect(response.ok()).toBe(true);
    const content = await response.text();

    for (const { slug } of CURATED_TEST_REPOS) {
      expect(content).toContain(slug);
    }
  });

  test('removed source-file and sitemap routes stay on the 404 page', async ({ page }) => {
    for (const path of ['/linux-kernel/file/README/', '/sitemap/base', '/sitemap/linux-kernel/0']) {
      const response = await page.goto(path, { waitUntil: 'networkidle' });
      expect(response?.status()).toBe(404);
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      expect(new URL(page.url()).pathname).toBe(path);
    }
  });

  test('has canonical URLs', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const canonical = await page.locator('link[rel="canonical"]').getAttribute('href');
    expectUrlPath(canonical, '/');
  });

  test('has valid structured data for the shipped product', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });

    const schemas = await page.locator('script[type="application/ld+json"]').allTextContents();
    const parsed = schemas.map((schema) => JSON.parse(schema) as Record<string, unknown>);
    const webApp = parsed.find((schema) => schema['@type'] === 'WebApplication');

    expect(webApp).toBeTruthy();
    expect(webApp?.description).toContain('indexed files');
  });

  test('curated repositories are crawlable links', async ({ page }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(
      page.getByRole('link').filter({ has: page.getByText('Linux', { exact: true }) })
    ).toHaveAttribute('href', '/linux-kernel/');
  });

  test('unrelated one-segment routes remain 404s', async ({ request }) => {
    const response = await request.get('/definitely-not-a-gitshaman-route/');
    expect(response.status()).toBe(404);
  });

  test('homepage has a single main landmark, document language, and ordered headings', async ({
    page,
  }) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    const main = page.getByRole('main');
    await expect(main).toHaveCount(1);
    await expect(page.getByRole('banner')).toBeVisible();
    await expect(main.getByRole('heading', { level: 1 })).toHaveCount(1);
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    expect(await page.evaluate(() => document.doctype?.name)).toBe('html');
    const levels = await main
      .locator('h1, h2, h3, h4, h5, h6')
      .evaluateAll((headings) => headings.map((heading) => Number(heading.tagName.slice(1))));
    for (let index = 1; index < levels.length; index++)
      expect(
        levels[index],
        `Heading h${levels[index]} follows h${levels[index - 1]}`
      ).toBeLessThanOrEqual(levels[index - 1] + 1);
  });

  test('curated repository routes serve HTML successfully', async ({ request }) => {
    for (const { slug } of CURATED_TEST_REPOS) {
      const response = await request.get(`/${slug}/`);
      expect(response.status(), slug).toBe(200);
      expect(response.headers()['content-type'], slug).toContain('text/html');
      expect(await response.text(), slug).toContain('source explorer');
    }
  });
});
