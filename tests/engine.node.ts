import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { buildEngine, NativeEngine } from '../packages/engine/src/native';
import { StaticEngine } from '../packages/engine/src/static';
import { WasmEngine } from '../packages/engine/src/wasm';
import type { EngineManifest } from '../packages/engine/src/types';
import { sha256 } from '../packages/cli/src/repository';
import { cliFixture } from './helpers/cli-fixture';
import { analyze, currentGeneration } from '../packages/cli/src/analysis';
import { callTool } from '../packages/cli/src/mcp';
import { ndcg, percentile, precisionRecall } from '../scripts/bench/metrics';

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-engine-'));
  fs.cpSync('tests/fixtures/engine', root, { recursive: true });
  return root;
}
function input(root: string, output: string) {
  const files = fs
    .readdirSync(root)
    .filter((file) => /\.(c|cpp|rs)$/.test(file))
    .map((file) => ({ path: file, hash: sha256(fs.readFileSync(path.join(root, file))) }));
  return {
    root,
    output,
    cache: path.join(root, '.cache'),
    signature: sha256(JSON.stringify(files)),
    files,
  };
}
const withoutRuntime = (value: unknown) => {
  const result = { ...(value as Record<string, unknown>) };
  delete result.durationMs;
  return result;
};

test('native and WASM retrieve the same cited context, respect token budgets, and reject corrupt blocks', async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'index');
  const manifest = await buildEngine(input(root, output));
  assert.ok(manifest.stats.symbolCount >= 8);
  const native = new NativeEngine();
  t.after(() => native.close());
  const wasm = await WasmEngine.create(fs.readFileSync('packages/engine/dist/engine.wasm'));
  let reads = 0;
  const browser = new StaticEngine(manifest, wasm, async (hash) => {
    reads++;
    return fs.readFileSync(path.join(output, 'blocks', hash));
  });
  for (const request of [
    { query: '*', mode: 'entities' as const, maxTokens: undefined },
    { query: 'authenticate', mode: 'entities' as const, maxTokens: undefined },
    { query: 'authenticate', scope: 'auth.c', mode: 'entities' as const, maxTokens: undefined },
    { query: 'authenticate', maxTokens: 128 },
    { query: 'validate token', maxTokens: 64 },
    { query: 'authenticate', mode: 'callees' as const },
    { query: 'auth.c', mode: 'definition' as const },
    { query: 'nonexistent_cryptographic_network_protocol', maxTokens: 128 },
  ]) {
    const local = await native.query(output, request);
    const web = await browser.query(request);
    assert.deepEqual(withoutRuntime(web), withoutRuntime(local));
    if ('scope' in request)
      assert.ok(local.definitions?.every((doc) => doc.path === request.scope));
    if (request.query === '*') {
      assert.equal(reads, 1, 'the overview loads one manifest-referenced catalog block');
      assert.ok(local.calls?.length);
    }
    assert.ok(local.tokens <= request.maxTokens! || request.maxTokens === undefined);
    if (request.query.startsWith('nonexistent')) assert.deepEqual(local.results, []);
    for (const hit of local.results ?? []) {
      const lines = fs.readFileSync(path.join(root, hit.path), 'utf8').split('\n');
      assert.ok(
        lines
          .slice(hit.startLine - 1, hit.endLine)
          .join('\n')
          .includes(hit.snippet.trimEnd()),
        hit.path
      );
    }
  }
  const before = reads;
  await browser.query({ query: 'authenticate', maxTokens: 128 });
  assert.equal(reads, before, 'a repeated query reuses verified blocks');
  const corrupt = new StaticEngine(manifest, wasm, async () => new Uint8Array([1, 2, 3]));
  await assert.rejects(corrupt.query({ query: 'authenticate' }), /checksum/);
});

test('shadowed function pointers and closures do not become invented call edges', async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'index');
  await buildEngine(input(root, output));
  const native = new NativeEngine();
  t.after(() => native.close());
  const response = await native.query(output, { query: 'dispatch', mode: 'callees' });
  assert.ok(response.calls?.length);
  assert.ok(response.calls?.every((call) => call.target === null));
  const real = await native.query(output, { query: 'authenticate', mode: 'callees' });
  assert.ok(real.calls?.some((call) => call.target && call.name === 'validate_token'));
});

test('incremental parse reuse and fresh rebuilds produce identical semantic blocks after edits, deletions and renames', async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await buildEngine(input(root, path.join(root, 'first')));
  const selected = input(root, path.join(root, 'racing'));
  fs.appendFileSync(path.join(root, 'auth.c'), '\n// changed after selection\n');
  await assert.rejects(buildEngine(selected), /Source changed during analysis/);
  fs.appendFileSync(
    path.join(root, 'auth.c'),
    '\nint additional(int token) { return authenticate(token); }\n'
  );
  fs.renameSync(path.join(root, 'lib.rs'), path.join(root, 'renamed.rs'));
  fs.unlinkSync(path.join(root, 'types.cpp'));
  const incremental = await buildEngine(input(root, path.join(root, 'incremental')));
  const fresh = await buildEngine({ ...input(root, path.join(root, 'fresh')), force: true });
  const blocks = (manifest: EngineManifest) => ({
    documents: manifest.documents,
    postings: manifest.postings,
    graph: manifest.graph,
    entities: manifest.entities,
    signature: manifest.signature,
  });
  assert.deepEqual(blocks(incremental), blocks(fresh));
  const warm = await buildEngine(input(root, path.join(root, 'warm')));
  assert.equal(warm.stats.parsedFiles, 0);
  assert.equal(warm.stats.reusedFiles, 2);
});

test('native generations default to no embeddings, preserve old snapshots, and expose read-only agent tools', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = await analyze(root);
  assert.equal(first.version, 2);
  assert.equal(first.embeddings, 'skipped');
  const current = currentGeneration(root);
  const previous = fs.readFileSync(path.join(current.directory, 'source/src/auth.ts'), 'utf8');
  fs.appendFileSync(
    path.join(root, 'src/auth.ts'),
    '\nexport function changed(){ return authenticate("x"); }'
  );
  const second = await analyze(root);
  assert.equal(second.engine?.stats.reusedFiles, 3);
  assert.equal(
    fs.readFileSync(path.join(current.directory, 'source/src/auth.ts'), 'utf8'),
    previous
  );
  const answer = (await callTool(root, 'query', { query: 'authenticate', maxTokens: 128 })) as {
    tokens: number;
    results: unknown[];
  };
  assert.ok(answer.results.length);
  assert.ok(answer.tokens <= 128);
  await assert.rejects(callTool(root, 'read', { path: '../gitshaman.json' }), /relative/);
  await assert.rejects(callTool(root, 'read', { path: '.env' }), /excluded|relative/);
  await assert.rejects(
    callTool(root, 'query', { query: 'authenticate', maxTokens: -1 }),
    /maxTokens/
  );
  const source = (await callTool(root, 'read', {
    path: 'src/auth.ts',
    startLine: 1,
    endLine: 3,
  })) as { snapshot: string; content: string };
  assert.equal(source.snapshot, second.signature);
  assert.match(source.content, /authenticate/);
  const pointer = fs.readFileSync(path.join(root, '.gitshaman/current.json'), 'utf8');
  await assert.rejects(analyze(root, { force: true, signal: AbortSignal.abort() }));
  assert.equal(fs.readFileSync(path.join(root, '.gitshaman/current.json'), 'utf8'), pointer);
});

test('benchmark metrics account for ranking and no-answer precision', () => {
  assert.equal(ndcg([3, 2], [3, 2]), 1);
  assert.ok(ndcg([2, 3], [3, 2]) < 1);
  assert.equal(percentile([3, 1, 2], 0.95), 3);
  assert.deepEqual(precisionRecall(0, 1, 0), { precision: 0, recall: 1 });
});

test('all nine source grammars extract definitions without a model', async (t) => {
  const engine = new NativeEngine();
  t.after(() => engine.close());
  const samples = [
    ['c', 'int answer(void) { return 42; }'],
    ['cpp', 'namespace App { int answer() { return 42; } }'],
    ['rs', 'pub fn answer() -> i32 { 42 }'],
    ['go', 'package app\nfunc answer() int { return 42 }'],
    ['py', 'def answer():\n    return 42\n'],
    ['js', 'export function answer() { return 42; }'],
    ['ts', 'export function answer(): number { return 42; }'],
    ['java', 'class App { public int answer() { return 42; } }'],
    ['php', '<?php function answer() { return 42; }'],
  ];
  for (const [extension, content] of samples) {
    const parsed = await engine.request<{
      documents: Array<{ name: string }>;
      diagnostics: string[];
    }>({ op: 'parse', request: { path: `sample.${extension}`, content } });
    assert.ok(
      parsed.documents.some((doc) => doc.name === 'answer'),
      extension
    );
    assert.deepEqual(parsed.diagnostics, [], extension);
  }
});

test('cancelling one native request preserves concurrent reply ordering', async (t) => {
  const engine = new NativeEngine();
  t.after(() => engine.close());
  const abort = new AbortController();
  const cancelled = engine.request(
    {
      op: 'parse',
      request: { path: 'sample.ts', content: 'export function answer() { return 42; }' },
    },
    abort.signal
  );
  const next = engine.request<{ version: number }>({ op: 'version' });
  abort.abort();
  await assert.rejects(cancelled, /cancel/);
  assert.equal((await next).version, 2);
});

test(
  'more than 5000 files and symbols beyond 64 KiB remain indexed',
  { timeout: 60000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-scale-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const files = Array.from({ length: 5001 }, (_, index) => {
      const file = `file${index}.c`;
      const content = `int symbol${index}(void) { return ${index}; }\n`;
      fs.writeFileSync(path.join(root, file), content);
      return { path: file, hash: sha256(content) };
    });
    const large = '/* padding */\n'.repeat(6000) + 'int beyond_limit(void) { return 42; }\n';
    fs.writeFileSync(path.join(root, 'large.c'), large);
    files.push({ path: 'large.c', hash: sha256(large) });
    const output = path.join(root, 'index');
    const manifest = await buildEngine({
      root,
      output,
      files,
      signature: sha256(JSON.stringify(files)),
      cache: path.join(root, 'cache'),
    });
    assert.equal(manifest.stats.fileCount, 5002);
    const engine = new NativeEngine();
    t.after(() => engine.close());
    const response = await engine.query(output, { query: 'beyond_limit', mode: 'definition' });
    assert.equal(response.definitions?.[0]?.startLine, 6001);
  }
);

test('SQ8 vector storage preserves nearest-neighbor recall and detects corrupt matrices', async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'index');
  const manifest = await buildEngine(input(root, output));
  const docs = Object.values(manifest.documents).flatMap(
    (reference) =>
      JSON.parse(fs.readFileSync(path.join(output, 'blocks', reference.hash), 'utf8')) as Array<{
        id: string;
        name: string;
        path: string;
      }>
  );
  const target = docs.find((doc) => doc.path === 'auth.c' && doc.name === 'authenticate')!;
  const raw = path.join(root, 'vectors.raw');
  const matrix = Buffer.concat(
    docs.map((doc, index) => {
      const bytes = Buffer.alloc(44);
      Buffer.from(doc.id, 'hex').copy(bytes);
      [doc.id === target.id ? 1 : -1, index / docs.length, 0.25].forEach((value, offset) =>
        bytes.writeFloatLE(value, 32 + offset * 4)
      );
      return bytes;
    })
  );
  fs.writeFileSync(raw, matrix);
  const engine = new NativeEngine();
  t.after(() => engine.close());
  const vectors = path.join(root, 'vectors.bin');
  const index = await engine.request<{ hash: string; bytes: number; clusters: number }>({
    op: 'vectors',
    request: { input: raw, output: vectors, dimension: 3, count: docs.length },
  });
  assert.equal(index.clusters, 0);
  assert.ok(index.bytes < docs.length * (32 + 3 * 8 + 16));
  const artifact = path.join(output, `vectors-${index.hash}.bin`);
  fs.copyFileSync(vectors, artifact);
  const answer = await engine.request<{ results: Array<{ id: string }> }>({
    op: 'query',
    directory: output,
    request: { query: 'unmatched_query', vector: [1, 0, 0], vectorIndex: index.hash },
  });
  assert.equal(answer.results[0].id, target.id);
  fs.writeFileSync(artifact + '.replacement', 'corrupted');
  fs.renameSync(artifact + '.replacement', artifact);
  await assert.rejects(
    engine.request({
      op: 'query',
      directory: output,
      request: { query: 'unmatched_query', vector: [1, 0, 0], vectorIndex: index.hash },
    }),
    /checksum|integrity/
  );
});

test('entity catalogs keep native/WASM parity for older manifests without a catalog', async (t) => {
  const root = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const output = path.join(root, 'index');
  const manifest = await buildEngine(input(root, output));
  assert.ok(manifest.entities);
  delete manifest.entities;
  fs.writeFileSync(path.join(output, 'manifest.json'), JSON.stringify(manifest));
  const engine = new NativeEngine();
  t.after(() => engine.close());
  const wasm = await WasmEngine.create(fs.readFileSync('packages/engine/dist/engine.wasm'));
  const browser = new StaticEngine(manifest, wasm, async (hash) =>
    fs.readFileSync(path.join(output, 'blocks', hash))
  );
  const request = { query: '*', mode: 'entities' as const };
  const local = await engine.query(output, request);
  assert.deepEqual(withoutRuntime(await browser.query(request)), withoutRuntime(local));
  assert.ok(local.definitions?.length);
  const ids = new Set(local.definitions.map((doc) => doc.id));
  assert.ok(
    local.calls?.every((call) => call.target && ids.has(call.source) && ids.has(call.target))
  );
});
