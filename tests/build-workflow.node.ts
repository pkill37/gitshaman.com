import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { prepareBrowserAssets } from '../scripts/prepare-public-assets';

const loader = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url));

test('shared script modules do not run their commands when imported', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'script-imports-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modules = [
    'corpus-state.ts',
    'corpus-map.ts',
    'corpus-manifest.ts',
    'compilation-database.ts',
    'prepare-public-assets.ts',
    'validate-guides.ts',
    'process-group.ts',
  ].map((file) => new URL(`../scripts/${file}`, import.meta.url).href);
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      `for (const module of ${JSON.stringify(modules)}) await import(module);`,
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '' } }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('merged corpus commands still report an empty local corpus', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-commands-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, status, message] of [
    ['corpus-state.ts', 0, /All cached curated repos have current sources and indexes/],
    ['compilation-database.ts', 1, /Snapshot is missing; run corpus:sync first/],
  ] as const) {
    const result = spawnSync(
      process.execPath,
      ['--import', loader, fileURLToPath(new URL(`../scripts/${file}`, import.meta.url))],
      { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '' } }
    );
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout + result.stderr, message);
  }
  assert.deepEqual(fs.readdirSync(root), []);
});

test('reading Next configuration leaves browser assets untouched', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'next-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      '--input-type=module',
      '-e',
      `const { default: config } = await import(${JSON.stringify(new URL('../next.config.ts', import.meta.url).href)}); config('phase-production-build');`,
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('listing the corpus needs neither external tools nor generated assets', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      fileURLToPath(new URL('../scripts/download-repos.ts', import.meta.url)),
      '--android',
      '--list',
    ],
    { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '' } }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /LineageOS\/android@/);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('browser preparation includes Monaco, retrieval worker, and both SQL.js runtimes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await prepareBrowserAssets(root);
  for (const file of [
    'monaco-editor/vs/editor/editor.worker.js',
    'monaco-editor/vs/language/json/json.worker.js',
    'monaco-editor/vs/language/css/css.worker.js',
    'monaco-editor/vs/language/html/html.worker.js',
    'monaco-editor/vs/language/typescript/ts.worker.js',
    'engine/worker.js',
  ])
    assert.ok(fs.statSync(path.join(root, file)).size > 0, file);
  for (const file of ['sql-wasm-browser.wasm', 'sql-wasm.wasm'])
    assert.deepEqual(
      fs.readFileSync(path.join(root, 'sqljs', file)).subarray(0, 4),
      Buffer.from([0, 97, 115, 109])
    );
});

test('shell preparation removes even a dangling corpus link', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-assets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'public'));
  const link = path.join(root, 'public/repos');
  fs.symlinkSync('missing-corpus', link, 'dir');
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      loader,
      fileURLToPath(new URL('../scripts/prepare-public-assets.ts', import.meta.url)),
      '--shell',
    ],
    { cwd: root, encoding: 'utf8' }
  );
  assert.equal(result.status, 0, result.stderr);
  assert.throws(() => fs.lstatSync(link), { code: 'ENOENT' });
  assert.ok(fs.existsSync(path.join(root, 'public/engine/worker.js')));
});
