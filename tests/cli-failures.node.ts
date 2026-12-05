import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { cliFixture } from './helpers/cli-fixture';
import { analyze, currentGeneration } from '../packages/cli/src/analysis';
import {
  DEFAULT_CONFIG,
  readConfig,
  sha256,
  withWriter,
  writeJson,
} from '../packages/cli/src/repository';
import { verify } from '../packages/cli/src/verify';
import { search } from '../packages/cli/src/search';
import { serveWorkspace } from '../packages/cli/src/server';

test('writer locks are released after synchronous and asynchronous failures', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await assert.rejects(
    withWriter(root, () => {
      throw new Error('sync failure');
    }),
    /sync failure/
  );
  await assert.rejects(
    withWriter(root, async () => {
      throw new Error('async failure');
    }),
    /async failure/
  );
  assert.equal(await withWriter(root, () => 42), 42);
  assert.equal(fs.existsSync(path.join(root, '.gitshaman/writer.lock')), false);
});

test('config validation rejects malformed JSON and invalid analysis settings', (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'gitshaman.json');
  for (const value of [
    null,
    [],
    {},
    { ...DEFAULT_CONFIG, analysis: null },
    { ...DEFAULT_CONFIG, version: 2 },
    { ...DEFAULT_CONFIG, analysis: { ...DEFAULT_CONFIG.analysis, exclude: [123] } },
    { ...DEFAULT_CONFIG, analysis: { ...DEFAULT_CONFIG.analysis, languages: null } },
    { ...DEFAULT_CONFIG, analysis: { ...DEFAULT_CONFIG.analysis, enrichment: 'unknown' } },
  ]) {
    writeJson(file, value);
    assert.throws(() => readConfig(root), /Invalid gitshaman.json/);
  }
  fs.writeFileSync(file, '{');
  assert.throws(() => readConfig(root), /Expected valid JSON/);
  fs.unlinkSync(file);
  assert.throws(() => readConfig(root), /gitshaman init/);
});

test('snapshot pointers reject corrupt and incompatible state', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => currentGeneration(root), /No analyzed snapshot/);
  for (const pointer of [null, {}, { generation: '../escape' }, { generation: '-'.repeat(36) }]) {
    writeJson(path.join(root, '.gitshaman/current.json'), pointer);
    assert.throws(() => currentGeneration(root), /Invalid snapshot pointer/);
  }
  fs.unlinkSync(path.join(root, '.gitshaman/current.json'));
  await analyze(root);
  const { directory } = currentGeneration(root);
  writeJson(path.join(directory, 'snapshot.json'), null);
  assert.throws(() => currentGeneration(root), /Incompatible snapshot/);
});

test('verify detects asset escapes and incompatible index metadata', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await analyze(root);
  const assets = path.join(root, '.gitshaman/test-assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'cli.js'), 'fixture');
  const manifest = { 'cli.js': sha256('fixture') };
  writeJson(path.join(assets, 'integrity.json'), manifest);
  assert.equal(verify(root, assets).ok, true);
  for (const value of [null, [], {}, { '../gitshaman.json': 'bad' }, { 'cli.js': 'bad' }]) {
    writeJson(path.join(assets, 'integrity.json'), value);
    assert.throws(() => verify(root, assets), /integrity|asset/);
  }
  fs.symlinkSync(path.join(root, 'README.md'), path.join(assets, 'external.js'));
  writeJson(path.join(assets, 'integrity.json'), {
    'external.js': sha256(fs.readFileSync(path.join(root, 'README.md'))),
  });
  assert.throws(() => verify(root, assets), /asset/);
  writeJson(path.join(assets, 'integrity.json'), manifest);
  const { directory } = currentGeneration(root);
  const db = new Database(path.join(directory, 'code-index.sqlite'));
  t.after(() => db.close());
  db.exec('UPDATE Metadata SET Version = 0');
  assert.throws(() => verify(root, assets), /Index metadata does not match/);
  await assert.rejects(search(directory, currentGeneration(root).snapshot, ''), /1–2000/);
  await assert.rejects(
    search(directory, currentGeneration(root).snapshot, 'x'.repeat(2001)),
    /1–2000/
  );
});

test('version 1 snapshots retain lexical search and integrity verification', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const snapshot = { ...(await analyze(root)), version: 1 as const };
  const { directory } = currentGeneration(root);
  writeJson(path.join(directory, 'snapshot.json'), snapshot);
  const db = new Database(path.join(directory, 'retrieval.sqlite'));
  try {
    db.exec(`
      CREATE TABLE Chunks(Id INTEGER PRIMARY KEY, Path TEXT, StartLine INTEGER, EndLine INTEGER, Content TEXT);
      CREATE VIRTUAL TABLE ChunkSearch USING fts5(Content, Path, content='Chunks', content_rowid='Id');
      INSERT INTO Chunks VALUES(1, 'src/auth.ts', 1, 1, 'function authenticate() {}');
      INSERT INTO ChunkSearch(rowid, Content, Path) SELECT Id, Content, Path FROM Chunks;
    `);
  } finally {
    db.close();
  }
  const results = await search(directory, snapshot, 'authenticate');
  assert.equal(results[0].path, 'src/auth.ts');
  assert.equal(results[0].provider, 'lexical');
  assert.equal(results[0].snapshot, snapshot.signature);
  const assets = path.join(root, '.gitshaman/test-assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'cli.js'), 'fixture');
  writeJson(path.join(assets, 'integrity.json'), { 'cli.js': sha256('fixture') });
  assert.equal(verify(root, assets).ok, true);
  const next = await analyze(root);
  assert.equal(next.version, 2);
  assert.equal(fs.existsSync(path.join(directory, 'retrieval.sqlite')), true);
  assert.equal(
    fs.existsSync(path.join(currentGeneration(root).directory, 'retrieval.sqlite')),
    false
  );
});

test('workspace confines symlinked assets and survives a missing SQLite stream', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await analyze(root);
  const assets = path.join(root, '.gitshaman/test-assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'index.html'), '<h1>Workspace</h1>');
  fs.symlinkSync(path.join(root, '.git/config'), path.join(assets, 'config.js'));
  const workspace = await serveWorkspace(root, assets);
  t.after(() => {
    workspace.server.closeAllConnections();
    workspace.server.close();
  });
  assert.equal((await fetch(new URL('/config.js', workspace.url))).status, 404);
  fs.unlinkSync(path.join(currentGeneration(root).directory, 'code-index.sqlite'));
  const response = await fetch(new URL('/api/index', workspace.url), {
    headers: { Authorization: `Bearer ${workspace.token}` },
  });
  assert.equal(response.status, 404);
  assert.equal((await fetch(workspace.url)).status, 200);
});
