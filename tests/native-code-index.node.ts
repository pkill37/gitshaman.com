import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { buildNativeCodeIndex } from '../scripts/native-code-index';
import { buildEngine, NativeEngine } from '../packages/engine/src/native';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';

test('corpus worker indexes regular files despite symlinks and stale manifest entries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/main.py'), 'def hello():\n    return 42\n');
  fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
  fs.writeFileSync(path.join(root, '._text.py'), 'def metadata(): pass');
  fs.writeFileSync(path.join(root, '.DS_Store'), 'metadata');
  fs.symlinkSync('src', path.join(root, 'directory-link'));
  fs.symlinkSync('missing', path.join(root, 'dangling-link'));
  fs.symlinkSync('src/main.py', path.join(root, 'file-link'));
  fs.symlinkSync('loop', path.join(root, 'loop'));
  fs.writeFileSync(
    path.join(root, 'repo-manifest.json'),
    JSON.stringify({
      buildSignature: 'symlink-regression',
      tree: [
        { name: '._text.py', type: 'f' },
        { name: '.DS_Store', type: 'f' },
        { name: '._missing-directory', type: 'd', children: [{ name: 'bad.py', type: 'f' }] },
        { name: 'src', type: 'd', children: [{ name: 'main.py', type: 'f' }] },
        // These entries reproduce existing manifests, which classify links as files.
        ...[
          'directory-link',
          'dangling-link',
          'file-link',
          'loop',
          'missing.py',
          'binary.dat',
          'src',
        ].map((name) => ({ name, type: 'f' })),
      ],
    })
  );
  const statsPath = path.join(root, 'stats.json');
  const cache = path.join(root, '.cache', 'code-index', 'parser');
  const run = (skipParserCache = false) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        path.resolve('node_modules/tsx/dist/loader.mjs'),
        path.resolve('scripts/code-index-worker.ts'),
        root,
        statsPath,
      ],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: path.resolve('tsconfig.json'),
          CODE_INDEX_SKIP_PARSER_CACHE: skipParserCache ? '1' : '0',
          EXPLORAR_SKIP_SEMANTIC_ENRICHMENT: '1',
        },
      }
    );
  const result = run();
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(
    result.stdout,
    /\[engine\] Parse and insert: 8\/8 files \(1 parsed, 0 cached, 7 skipped/
  );
  assert.doesNotMatch(result.stdout, /Scan and hash source files/);
  assert.match(result.stdout, /\[engine\] Resolve call targets/);
  const stats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  assert.equal(stats.fileCount, 1);
  assert.equal(stats.truncatedFileCount, 7);
  const db = new Database(path.join(root, 'code-index.sqlite'), { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT Path FROM Files').all(), [{ Path: 'src/main.py' }]);
    assert.ok(db.prepare("SELECT Name FROM Symbols WHERE Name = 'hello'").get());
  } finally {
    db.close();
  }
  assert.ok(fs.existsSync(path.join(root, 'engine/manifest.json')));
  assert.equal(fs.existsSync(path.join(root, 'engine/blocks')), false);
  const native = new NativeEngine();
  t.after(() => native.close());
  const response = await native.query(path.join(root, 'engine'), {
    query: 'hello',
    maxTokens: 128,
  });
  assert.ok(response.results.some((hit) => hit.path === 'src/main.py'));
  assert.match(result.stdout, /Replace index files/);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(root, 'repo-index-status.json'), 'utf8')).status,
    'complete'
  );
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith('.index-')),
    []
  );
  assert.ok(stats.timings.scanMs >= 0);
  assert.ok(
    stats.durationMs >=
      Object.values(stats.timings as Record<string, number>).reduce((a, b) => a + b, 0) -
        (stats.timings.parseAndInsertMs ?? 0) -
        (stats.timings.resolveMs ?? 0) -
        (stats.timings.artifactsMs ?? 0)
  );
  fs.writeFileSync(path.join(root, 'engine/packs/obsolete'), 'obsolete');
  fs.mkdirSync(path.join(root, 'engine/blocks'));
  fs.writeFileSync(path.join(root, 'engine/blocks/legacy'), 'legacy');
  const warm = run();
  assert.equal(warm.status, 0, warm.stderr || warm.stdout);
  assert.equal(fs.existsSync(path.join(root, 'engine/packs/obsolete')), false);
  assert.equal(fs.existsSync(path.join(root, 'engine/blocks')), false);
  const warmStats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  assert.equal(warmStats.reusedFiles, 1);
  assert.equal(warmStats.parsedFiles, 0);
  fs.rmSync(cache, { recursive: true });
  const uncached = run(true);
  assert.equal(uncached.status, 0, uncached.stderr || uncached.stdout);
  const uncachedStats = JSON.parse(fs.readFileSync(statsPath, 'utf8'));
  assert.equal(uncachedStats.parsedFiles, 1);
  assert.equal(uncachedStats.reusedFiles, 0);
  assert.equal(fs.existsSync(cache), false);
  assert.deepEqual(
    fs.readdirSync(root).filter((name) => name.startsWith('.index-')),
    []
  );
});

test('parser caches survive moving a source tree when given a stable identity', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'parser-cache-move-'));
  const cacheKey = JSON.stringify(['relocation-fixture', root]);
  const cache = path.resolve(
    '.cache/code-index/parser',
    createHash('sha256').update(cacheKey).digest('hex')
  );
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  });
  const source = path.join(root, 'temporary');
  const moved = path.join(root, 'published');
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, 'main.py'), 'def hello():\n    return 42\n');
  const tree = [{ name: 'main.py', path: 'main.py', type: 'file' as const }];
  const first = await buildNativeCodeIndex(source, tree, 'cache-move', {
    cacheKey,
    includeGuides: false,
  });
  assert.equal(first.parsedFiles, 1);
  fs.renameSync(source, moved);
  const next = await buildNativeCodeIndex(moved, tree, 'cache-move', {
    cacheKey,
    includeGuides: false,
  });
  assert.equal(next.parsedFiles, 0);
  assert.equal(next.reusedFiles, 1);
});

test('SQLite export uses spooled analyzed bytes after original source is unavailable', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-spool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const text = 'def hello():\n    return "café"\n';
  fs.writeFileSync(path.join(source, 'main.py'), text);
  fs.writeFileSync(path.join(source, 'empty.txt'), '');
  const artifact = path.join(root, 'artifact');
  const manifest = await buildEngine({
    root: source,
    output: artifact,
    cache: path.join(root, 'cache'),
    signature: 'spool-regression',
    files: [{ path: 'main.py' }, { path: 'empty.txt' }],
    selectTextFiles: true,
  });
  assert.equal(manifest.stats.fileCount, 2);
  assert.equal(manifest.stats.sourceBytes, Buffer.byteLength(text));
  fs.renameSync(source, path.join(root, 'removed-source'));
  const output = path.join(root, 'export.sqlite');
  exportCompatibilityIndex({
    source,
    artifact,
    output,
    manifest,
    owner: 'fixture',
    repo: 'spool',
    revision: 'test',
    includeGuides: false,
  });
  const db = new Database(output, { readonly: true });
  try {
    assert.deepEqual(db.prepare('SELECT Content FROM FileSearch WHERE Path=?').get('main.py'), {
      Content: text,
    });
    assert.deepEqual(db.prepare('SELECT Content FROM FileSearch WHERE Path=?').get('empty.txt'), {
      Content: '',
    });
  } finally {
    db.close();
  }
});
