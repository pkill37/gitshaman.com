import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';
import {
  analyzeSource,
  isSourceResource,
  MAX_SOURCE_LENGTH,
  repositoryTarget,
  safeResourceUrl,
} from '../packages/webextension/src/signals';

test('extension routes files, lines, and explicit slash refs using the website contract', () => {
  const target = new URL(
    repositoryTarget(
      'https://github.com/acme/widget/blob/feature/api/src/main.ts?ref=feature/api&secret=abc#L42'
    )!
  );
  assert.equal(target.origin, 'https://gitshaman.com');
  assert.equal(target.searchParams.get('ref'), 'feature/api');
  assert.equal(target.searchParams.get('file'), 'src/main.ts');
  assert.equal(target.searchParams.get('line'), '42');
  assert.equal(target.searchParams.has('secret'), false);
  for (const invalid of [
    'javascript:alert(1)',
    'https://github.com.evil.test/a/b',
    'https://user:pass@github.com/a/b',
    'http://github.com/a/b',
    'https://github.com/a/b/pull/1',
  ]) {
    assert.equal(repositoryTarget(invalid), null);
  }
});

test('resource filtering and exported URLs exclude credentials, query strings, and fragments', () => {
  assert.equal(
    safeResourceUrl('https://cdn.test/app.js?token=secret#session'),
    'https://cdn.test/app.js'
  );
  assert.equal(isSourceResource('https://cdn.test/app.mjs?v=1'), true);
  assert.equal(isSourceResource('https://cdn.test/photo.png'), false);
  assert.equal(isSourceResource('data:text/javascript,test'), false);
  assert.equal(safeResourceUrl('https://user:pass@cdn.test/app.js'), null);
});

test('inspection extracts bounded repository clues, relative maps, and literal search locations', () => {
  const result = analyzeSource(
    'https://cdn.test/dist/app.js?token=secret',
    [
      '/* https://github.com/acme/widget.git https://github.com/acme/widget */',
      'const socket = new WebSocket("wss://example.test");',
      '//# sourceMappingURL=app.js.map?secret=abc',
      '//# sourceMappingURL=data:application/json;base64,e30=',
      '//# sourceMappingURL=javascript:alert(1)',
    ].join('\n'),
    'websocket'
  );
  assert.deepEqual(result.repositories, ['https://github.com/acme/widget']);
  assert.deepEqual(result.sourceMaps, ['https://cdn.test/dist/app.js.map', 'inline source map']);
  assert.equal(result.matches[0].line, 2);
  assert.match(result.matches[0].preview, /WebSocket/);
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.equal(
    analyzeSource('https://a.test/a.js', 'a'.repeat(MAX_SOURCE_LENGTH) + 'WebSocket', 'WebSocket')
      .matches.length,
    0
  );
  assert.equal(
    analyzeSource('https://a.test/a.js', 'a'.repeat(MAX_SOURCE_LENGTH + 1)).truncated,
    true
  );
  assert.equal(
    analyzeSource('https://a.test/a.js', 'fetch()\n'.repeat(100), 'fetch').matches.length,
    20
  );
});

test('packaged manifests have local scripts and minimal permissions', async () => {
  for (const browser of ['chrome', 'firefox']) {
    const root = new URL(`../packages/webextension/dist/${browser}/`, import.meta.url);
    const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
    assert.deepEqual(manifest.permissions, ['activeTab']);
    assert.equal(manifest.host_permissions, undefined);
    assert.equal(manifest.manifest_version, 3);
    assert.equal(Boolean(manifest.browser_specific_settings), browser === 'firefox');
    for (const file of [
      'popup.js',
      'panel.js',
      'devtools.js',
      manifest.action.default_popup,
      manifest.devtools_page,
    ]) {
      assert.ok((await readFile(new URL(file, root))).length);
    }
  }
});
