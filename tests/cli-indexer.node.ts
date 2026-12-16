import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { analyze, currentGeneration, freshness } from '../packages/cli/src/analysis';
import { parseCommandLine } from '../packages/cli/src/arguments';
import { queryRepository } from '../packages/cli/src/query';
import { serveWorkspace } from '../packages/cli/src/server';
import { cliFixture } from './helpers/cli-fixture';

test('query arguments enforce supported modes, scope, and token budgets', () => {
  for (const args of [
    ['query'],
    ['query', '   '],
    ['query', 'token', 'extra'],
    ['query', 'token', '--mode', 'unknown'],
    ['query', 'token', '--scope', '../outside'],
    ['query', 'token', '--scope', '/absolute'],
    ['query', 'token', '--mode', 'hybrid'],
    ['embed'],
    ['analyze', '--with-embeddings'],
    ['analyze', '--no-embed'],
    ...['0', '-1', '1.5', '65537', 'NaN', 'Infinity', '1e3', '0x10', ''].map((budget) => [
      'query',
      'token',
      `--max-tokens=${budget}`,
    ]),
  ]) {
    assert.throws(() => parseCommandLine(args), args.join(' '));
  }
  for (const budget of ['1', '65536']) {
    const parsed = parseCommandLine(['query', 'token', '--max-tokens', budget]);
    assert.equal(parsed.values['max-tokens'], budget);
  }
  for (const mode of ['structural', 'entities', 'definition', 'references', 'callers', 'callees']) {
    assert.equal(parseCommandLine(['query', 'token', '--mode', mode]).values.mode, mode);
  }
});

test('CLI analysis publishes renames and deletions while preserving previous generations', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initial = await analyze(root);
  const previous = currentGeneration(root);
  fs.renameSync(path.join(root, 'src/token.ts'), path.join(root, 'src/renamed.ts'));
  fs.unlinkSync(path.join(root, 'src/auth.ts'));
  fs.writeFileSync(path.join(root, 'src/new.ts'), 'export function replacement() { return 42; }\n');
  const observed = freshness(root, initial);
  for (const file of ['src/auth.ts', 'src/token.ts', 'src/renamed.ts', 'src/new.ts']) {
    assert.ok(observed.changed.includes(file), file);
  }
  const next = await analyze(root);
  assert.notEqual(next.generation, initial.generation);
  assert.equal(next.files['src/auth.ts'], undefined);
  assert.equal(next.files['src/token.ts'], undefined);
  assert.ok(next.files['src/renamed.ts']);
  assert.ok(next.files['src/new.ts']);
  assert.equal(next.engine?.stats.parsedFiles, 2);
  assert.equal(next.engine?.stats.reusedFiles, Object.keys(initial.files).length - 2);
  assert.deepEqual(
    (await queryRepository(root, { query: 'authenticate', mode: 'definition' })).definitions,
    []
  );
  const renamed = await queryRepository(root, { query: 'verifyToken', mode: 'definition' });
  assert.equal(renamed.definitions?.[0].path, 'src/renamed.ts');
  assert.match(
    fs.readFileSync(path.join(previous.directory, 'source/src/auth.ts'), 'utf8'),
    /authenticate/
  );
  const unchanged = await analyze(root);
  assert.equal(unchanged.unchanged, true);
  assert.equal(unchanged.generation, next.generation);
  assert.equal(
    fs.existsSync(path.join(currentGeneration(root).directory, 'engine/code-map')),
    false
  );
  assert.equal(fs.readdirSync(path.join(root, '.gitshaman/generations')).length, 2);
  fs.unlinkSync(path.join(currentGeneration(root).directory, 'engine/manifest.json'));
  const repaired = await analyze(root);
  assert.notEqual(repaired.generation, next.generation);
  assert.ok(fs.existsSync(path.join(currentGeneration(root).directory, 'engine/manifest.json')));
});

test('packaged CLI queries return JSON citations and actionable errors', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cli = path.resolve('packages/cli/dist/cli.js');
  const run = (args: string[]) =>
    spawnSync(process.execPath, [cli, ...args, '--repo', root, '--json'], {
      encoding: 'utf8',
      timeout: 15000,
    });
  const missing = run(['query', 'authenticate']);
  assert.equal(missing.status, 1, missing.stderr);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /Run gitshaman analyze/);
  const snapshot = await analyze(root);
  const result = run(['query', 'authenticate', '--scope', 'src/auth.ts', '--max-tokens', '128']);
  assert.equal(result.status, 0, result.stderr);
  const answer = JSON.parse(result.stdout);
  assert.equal(answer.snapshot, snapshot.signature);
  assert.ok(answer.tokens > 0 && answer.tokens <= 128);
  assert.ok(answer.results.length > 0);
  assert.ok(answer.results.every((hit: { path: string }) => hit.path === 'src/auth.ts'));
  assert.match(answer.results[0].snippet, /authenticate/);
  const callers = run(['query', 'verifyToken', '--mode', 'callers']);
  assert.equal(callers.status, 0, callers.stderr);
  assert.ok(
    JSON.parse(callers.stdout).calls.some(
      (call: { name: string; target: string | null }) => call.name === 'verifyToken' && call.target
    )
  );
  const hybrid = run(['query', 'authenticate', '--mode', 'hybrid']);
  assert.equal(hybrid.status, 1, hybrid.stderr);
  assert.equal(hybrid.stdout, '');
  assert.match(hybrid.stderr, /Unknown query mode/);
});

test('workspace query requests accept result limits and support navigation modes', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await analyze(root);
  const workspace = await serveWorkspace(root, path.resolve('packages/cli/dist/workspace'));
  t.after(() => {
    workspace.server.closeAllConnections();
    workspace.server.close();
  });
  for (const mode of ['structural', 'entities', 'definition', 'references', 'callers', 'callees']) {
    const request = { query: 'verifyToken', mode, limit: 1, maxTokens: 128 };
    const url = new URL('/api/query', workspace.url);
    url.searchParams.set('request', JSON.stringify(request));
    const response = await fetch(url, { headers: { Authorization: `Bearer ${workspace.token}` } });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    assert.ok(answer.snapshot);
    if (mode === 'structural') assert.equal(answer.results.length, 1);
    if (mode === 'definition') assert.equal(answer.definitions[0].name, 'verifyToken');
    if (mode === 'callers')
      assert.ok(answer.calls.some((call: { target: string | null }) => call.target));
  }
  for (const limit of [0, -1, 1.5, 1001, '1', null]) {
    await assert.rejects(
      queryRepository(root, { query: 'token', limit: limit as number }),
      /limit/
    );
  }
  for (const request of [
    null,
    [],
    { query: '' },
    { query: 'token', mode: 'unknown' },
    { query: 'token', entityFilter: 'unknown' },
    { query: 'token', scope: '../outside' },
    { query: 'token', sourcePath: '/absolute' },
    { query: 'token', line: 0 },
    { query: 'token', maxTokens: -1 },
    { query: 'token', limit: '1' },
    { query: 'token', anchors: [false] },
    { query: 'token', knownSymbols: 'token' },
    { query: 'token', typo: true },
  ]) {
    const url = new URL('/api/query', workspace.url);
    url.searchParams.set('request', JSON.stringify(request));
    const response = await fetch(url, { headers: { Authorization: `Bearer ${workspace.token}` } });
    assert.equal(response.status, 400, JSON.stringify(request));
    assert.ok((await response.json()).error);
  }
  await assert.doesNotReject(queryRepository(root, { query: 'token', limit: 1000 }));
  await assert.doesNotReject(
    queryRepository(root, { query: '*', mode: 'entities', entityFilter: 'records' })
  );
  await assert.doesNotReject(
    queryRepository(root, { query: '*', mode: 'entities', entityFilter: 'all' })
  );
});
