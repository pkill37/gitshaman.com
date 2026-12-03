import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import Database from 'better-sqlite3';

test('corpus worker indexes regular files despite symlinks and stale manifest entries', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-worker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/main.py'), 'def hello():\n    return 42\n');
  fs.writeFileSync(path.join(root, 'binary.dat'), Buffer.from([0, 1, 2]));
  fs.symlinkSync('src', path.join(root, 'directory-link'));
  fs.symlinkSync('missing', path.join(root, 'dangling-link'));
  fs.symlinkSync('src/main.py', path.join(root, 'file-link'));
  fs.symlinkSync('loop', path.join(root, 'loop'));
  fs.writeFileSync(
    path.join(root, 'repo-manifest.json'),
    JSON.stringify({
      buildSignature: 'symlink-regression',
      tree: [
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
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/code-index-worker.ts', root, statsPath],
    { encoding: 'utf8', env: { ...process.env, EXPLORAR_SKIP_SEMANTIC_ENRICHMENT: '1' } }
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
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
});
