import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { cliFixture } from './helpers/cli-fixture';
import { analyze, checksums, currentGeneration, freshness } from '../packages/cli/src/analysis';
import {
  git,
  initialize,
  readConfig,
  repositoryRoot,
  workingFiles,
  withWriter,
} from '../packages/cli/src/repository';
import { search } from '../packages/cli/src/search';
import { serveWorkspace } from '../packages/cli/src/server';

test('init, worktree discovery, exclusions, nested repositories, and symlinks', (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initialize(root);
  initialize(root);
  assert.equal(
    fs.readFileSync(path.join(root, '.gitignore'), 'utf8').split('.gitshaman/').length,
    2
  );
  assert.equal(repositoryRoot(path.join(root, 'src')), fs.realpathSync(root));
  fs.mkdirSync(path.join(root, 'ignored'));
  fs.writeFileSync(path.join(root, 'ignored/private.ts'), 'secret');
  fs.writeFileSync(path.join(root, '.env'), 'TOKEN=private');
  fs.writeFileSync(path.join(root, 'binary.txt'), Buffer.from([0, 1, 2]));
  fs.symlinkSync(path.join(root, 'src/auth.ts'), path.join(root, 'linked.ts'));
  fs.writeFileSync(path.join(root, 'file with spaces.ts'), 'export const spaced = 1;');
  fs.writeFileSync(path.join(root, '.gitshamanignore'), 'README.md\n');
  const files = workingFiles(root, readConfig(root).analysis).files;
  assert(files.includes('file with spaces.ts'));
  assert(!files.includes('README.md'));
  for (const excluded of ['.env', 'binary.txt', 'linked.ts', 'ignored/private.ts'])
    assert(!files.includes(excluded));
  const linked = path.join(root, '.gitshaman/worktree');
  git(root, ['worktree', 'add', '-b', 'linked', linked]);
  assert.equal(repositoryRoot(path.join(linked, 'src')), fs.realpathSync(linked));
  fs.mkdirSync(path.join(root, 'nested'));
  git(path.join(root, 'nested'), ['init']);
  fs.writeFileSync(path.join(root, 'nested/private.ts'), 'private');
  assert(
    !workingFiles(root, readConfig(root).analysis).files.some((file) => file.startsWith('nested/'))
  );
});

test('analysis generations, retrieval, freshness, committed snapshots, and writer isolation', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = await analyze(root);
  assert(initial.stats.symbolCount > 0);
  const unchanged = await analyze(root);
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.generation, initial.generation);
  const { directory } = currentGeneration(root);
  const results = await search(directory, initial, 'authenticate');
  assert.equal(results[0].path, 'src/auth.ts');
  assert.equal(results[0].snapshot, initial.signature);
  fs.appendFileSync(path.join(root, 'src/auth.ts'), '\nexport const edited = true;');
  const observed = checksums(root);
  assert(observed.stale);
  assert.equal(currentGeneration(root).snapshot.signature, initial.signature);
  assert(freshness(root, initial).changed.includes('src/auth.ts'));
  const committed = await analyze(root, { committed: true });
  assert.equal(committed.signature, initial.signature);
  assert(
    !fs
      .readFileSync(path.join(currentGeneration(root).directory, 'source/src/auth.ts'), 'utf8')
      .includes('edited')
  );
  const pointer = fs.readFileSync(path.join(root, '.gitshaman/current.json'), 'utf8');
  await assert.rejects(analyze(root, { signal: AbortSignal.abort(), force: true }), /abort/i);
  assert.equal(fs.readFileSync(path.join(root, '.gitshaman/current.json'), 'utf8'), pointer);
  await withWriter(root, async () => {
    assert.throws(() => withWriter(root, async () => undefined), /writer/);
  });
  assert(!fs.existsSync(path.join(root, '.gitshaman/writer.lock')));
});

test('local server authorizes requests, confines source, and exposes search and index', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await analyze(root);
  const assets = path.join(root, '.gitshaman/assets');
  fs.mkdirSync(assets);
  fs.writeFileSync(path.join(assets, 'index.html'), '<h1>Workspace</h1>');
  const { server, url, token } = await serveWorkspace(root, assets);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = new URL(url).origin;
  const headers = { Authorization: `Bearer ${token}` };
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>';
  fs.writeFileSync(path.join(root, 'logo.svg'), svg);
  fs.mkdirSync(path.join(root, 'ignored'));
  fs.writeFileSync(path.join(root, 'ignored/logo.svg'), svg);
  fs.symlinkSync(path.join(root, 'logo.svg'), path.join(root, 'linked.svg'));
  assert.equal((await fetch(`${origin}/api/image?path=logo.svg`)).status, 401);
  const image = await fetch(`${origin}/api/image?path=logo.svg`, { headers });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/svg+xml');
  assert.equal(await image.text(), svg);
  for (const file of [
    '../logo.svg',
    '.git/config',
    'src/auth.ts',
    'ignored/logo.svg',
    'linked.svg',
  ]) {
    assert.equal(
      (await fetch(`${origin}/api/image?path=${encodeURIComponent(file)}`, { headers })).status,
      404
    );
  }
  assert.equal((await fetch(`${origin}/api/status`)).status, 401);
  assert.equal(
    (
      await fetch(`${origin}/api/status`, {
        headers: { ...headers, Origin: 'https://evil.invalid' },
      })
    ).status,
    403
  );
  assert.equal(
    (await fetch(`${origin}/api/file?path=..%2F.git%2Fconfig`, { headers })).status,
    404
  );
  assert.equal((await fetch(`${origin}/api/file?path=.env`, { headers })).status, 404);
  assert.equal((await fetch(`${origin}/api/status`, { headers })).status, 200);
  assert.equal((await fetch(`${origin}/api/index`, { headers })).status, 200);
  assert.equal((await fetch(`${origin}/api/code-map?file=manifest.json`)).status, 401);
  const mapResponse = await fetch(`${origin}/api/code-map?file=manifest.json`, { headers });
  assert.equal(mapResponse.status, 200);
  const map = (await mapResponse.json()) as { version: number; chunks: Array<{ file: string }> };
  assert.equal(map.version, 2);
  assert.ok(map.chunks.length);
  assert.equal(
    (await fetch(`${origin}/api/code-map?file=${map.chunks[0].file}`, { headers })).status,
    200
  );
  assert.equal(
    (await fetch(`${origin}/api/code-map?file=..%2Fmanifest.json`, { headers })).status,
    400
  );
  const results = (await (
    await fetch(`${origin}/api/search?q=authenticate`, { headers })
  ).json()) as Array<{ path: string }>;
  assert.equal(results[0].path, 'src/auth.ts');
  assert.equal((await fetch(`${origin}/api/status`, { method: 'POST', headers })).status, 405);
});
