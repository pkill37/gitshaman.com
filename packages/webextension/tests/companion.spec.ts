import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

test.beforeEach(async ({ page }, testInfo) => {
  const browser = testInfo.project.name === 'firefox' ? 'firefox' : 'chrome';
  await page.route('https://extension.test/**', async (route) => {
    const file = new URL(route.request().url()).pathname.slice(1);
    if (!/^(?:popup|panel|devtools)\.(?:html|js)$|^style\.css$/.test(file)) return route.abort();
    const body = await readFile(new URL(`../dist/${browser}/${file}`, import.meta.url));
    await route.fulfill({
      body,
      contentType: file.endsWith('.html')
        ? 'text/html'
        : file.endsWith('.css')
          ? 'text/css'
          : 'text/javascript',
    });
  });
  await page.addInitScript((promiseAPI) => {
    const state = { opened: '', resource: '', line: -1, navigate: () => {} };
    Object.assign(window, { extensionState: state });
    const resource = {
      url: 'https://cdn.test/app.js?secret=hidden',
      getContent: (callback?: (text: string, encoding: string) => void) => {
        const content =
          '/* https://github.com/acme/widget */\nfetch("/api");\n//# sourceMappingURL=app.js.map';
        if (promiseAPI) return Promise.resolve([content, '']);
        callback!(content, '');
        return undefined;
      },
    };
    const api = {
      runtime: {},
      tabs: {
        query: async () => [{ url: 'https://github.com/acme/widget/blob/main/app.js#L2' }],
        create: async ({ url }: { url: string }) => {
          state.opened = url;
        },
      },
      devtools: {
        inspectedWindow: {
          getResources: (callback?: (resources: unknown[]) => void) => {
            if (promiseAPI) return Promise.resolve([resource]);
            callback!([resource]);
            return undefined;
          },
        },
        panels: {
          openResource: (url: string, line: number) => {
            state.resource = url;
            state.line = line;
          },
        },
        network: {
          onNavigated: {
            addListener: (callback: () => void) => {
              state.navigate = callback;
            },
          },
        },
      },
    };
    Object.assign(window, promiseAPI ? { browser: api } : { chrome: api });
    window.close = () => {};
  }, browser === 'firefox');
});

test('popup pre-fills the current GitHub file and opens the correct source location', async ({
  page,
}) => {
  await page.goto('https://extension.test/popup.html');
  await expect(page.getByLabel('GitHub URL')).toHaveValue(/app.js#L2/);
  await page.getByRole('button', { name: 'Open in Gitshaman' }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { extensionState: { opened: string } }).extensionState.opened
      )
    )
    .toContain('file=app.js&line=2');
  await page.getByLabel('GitHub URL').fill('https://github.com.evil.test/acme/widget');
  await page.getByRole('button', { name: 'Open in Gitshaman' }).click();
  await expect(page.getByRole('status')).toContainText('Enter a public HTTPS');
});

test('panel inspects source, navigates to matching lines, exports, and clears on navigation', async ({
  page,
}) => {
  await page.goto('https://extension.test/panel.html');
  await expect(page.locator('article')).toHaveCount(0);
  await page.getByLabel('Find in loaded source').fill('fetch');
  await page.getByRole('button', { name: 'Inspect source' }).click();
  await expect(page.getByRole('status')).toContainText('Inspected 1 resources');
  await expect(page.getByRole('link', { name: 'Explore acme/widget' })).toHaveAttribute(
    'href',
    'https://gitshaman.com/acme/widget/'
  );
  await expect(page.locator('article')).toContainText('Source map: https://cdn.test/app.js.map');
  await page.getByRole('button', { name: 'Open line 2' }).click();
  const state = await page.evaluate(
    () =>
      (window as unknown as { extensionState: { resource: string; line: number } }).extensionState
  );
  expect(state.resource).toBe('https://cdn.test/app.js?secret=hidden');
  expect(state.line).toBe(1);
  const downloadPromise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Export report' }).click();
  const download = await downloadPromise;
  const report = JSON.parse(await readFile((await download.path())!, 'utf8'));
  expect(report.resources[0].matches[0].line).toBe(2);
  expect(JSON.stringify(report)).not.toContain('secret');
  await page.evaluate(() =>
    (window as unknown as { extensionState: { navigate: () => void } }).extensionState.navigate()
  );
  await expect(page.locator('article')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Export report' })).toBeDisabled();
});
