import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { callTool, serveMcp } from '../packages/cli/src/mcp';
import type { EngineResponse } from '../packages/engine/src/types';
import { analyze, currentGeneration } from '../packages/cli/src/analysis';
import { watchAnalysis } from '../packages/cli/src/watch';
import { cliFixture } from './helpers/cli-fixture';

test('MCP transport emits JSON only, advertises read-only tools, and returns structured citations', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  await analyze(root);
  const input = new PassThrough(),
    output = new PassThrough();
  let text = '';
  output.on('data', (bytes) => {
    text += String(bytes);
  });
  const serving = serveMcp(root, input, output);
  const messages = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/list' },
    {
      id: 3,
      method: 'tools/call',
      params: { name: 'query', arguments: { query: 'authenticate', maxTokens: 128 } },
    },
    {
      id: 4,
      method: 'tools/call',
      params: { name: 'read', arguments: { path: '../.git/config' } },
    },
    { id: 5, method: 'unknown' },
    { id: 6, method: 'tools/call', params: { name: 'files', arguments: { scope: 'src' } } },
    {
      id: 7,
      method: 'tools/call',
      params: { name: 'symbols', arguments: { scope: 'src/auth.ts' } },
    },
    {
      id: 8,
      method: 'tools/call',
      params: { name: 'search', arguments: { query: 'verifyToken(token)' } },
    },
    { id: 9, method: 'tools/call', params: { name: 'files', arguments: { limit: 0 } } },
  ];
  for (const message of messages)
    input.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  input.end('not-json\n');
  await serving;
  const replies = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(replies.length, 10);
  const byId = new Map(replies.map((reply) => [reply.id, reply]));
  assert.equal(byId.get(1).result.serverInfo.name, 'gitshaman');
  assert.deepEqual(
    byId
      .get(2)
      .result.tools.map((tool: { name: string }) => tool.name)
      .sort(),
    [
      'callees',
      'callers',
      'definition',
      'files',
      'query',
      'read',
      'references',
      'search',
      'status',
      'symbols',
    ].sort()
  );
  assert.ok(
    byId
      .get(2)
      .result.tools.every(
        (tool: { annotations: { readOnlyHint: boolean } }) => tool.annotations.readOnlyHint
      )
  );
  assert.deepEqual(byId.get(6).result.structuredContent.files, ['src/auth.ts', 'src/token.ts']);
  assert.ok(
    byId
      .get(7)
      .result.structuredContent.definitions.some(
        (doc: { name: string }) => doc.name === 'authenticate'
      )
  );
  assert.equal(byId.get(8).result.structuredContent.results[0].line, 3);
  assert.equal(byId.get(9).result.isError, true);
  const answer = byId.get(3).result.structuredContent;
  assert.equal(answer.snapshot, currentGeneration(root).snapshot.signature);
  assert.ok(answer.tokens <= 128);
  assert.ok(answer.results.some((hit: { path: string }) => hit.path === 'src/auth.ts'));
  assert.equal(byId.get(4).result.isError, true);
  assert.equal(byId.get(5).error.code, -32601);
  assert.equal(byId.get(null).error.code, -32700);
});

test('MCP browsing tools paginate, scope by path boundaries, and search immutable source literally', async (t) => {
  const root = cliFixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src-other'));
  fs.writeFileSync(path.join(root, 'src-other/other.ts'), 'export const sibling = 1;\n');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=private-token');
  const snapshot = await analyze(root);
  fs.writeFileSync(path.join(root, 'src/auth.ts'), 'working tree replacement');
  fs.writeFileSync(path.join(root, 'src/new.ts'), 'export const unindexed = 1;');

  type FilePage = { snapshot: string; files: string[]; total: number; nextOffset: number | null };
  const first = (await callTool(root, 'files', { scope: 'src', limit: 1 })) as FilePage;
  assert.equal(first.snapshot, snapshot.signature);
  assert.deepEqual(first.files, ['src/auth.ts']);
  assert.equal(first.total, 2);
  assert.equal(first.nextOffset, 1);
  const second = (await callTool(root, 'files', {
    scope: 'src',
    limit: 1,
    offset: first.nextOffset,
  })) as FilePage;
  assert.deepEqual(second.files, ['src/token.ts']);
  assert.equal(second.nextOffset, null);
  const empty = (await callTool(root, 'files', { offset: 10000 })) as FilePage;
  assert.deepEqual(empty.files, []);
  assert.equal(empty.nextOffset, null);
  const exact = (await callTool(root, 'files', { scope: 'src/auth.ts' })) as FilePage;
  assert.deepEqual(exact.files, ['src/auth.ts']);

  type SearchPage = {
    snapshot: string;
    results: Array<{ path: string; line: number; column: number; preview: string }>;
    nextOffset: number | null;
  };
  const literal = (await callTool(root, 'search', {
    query: 'verifyToken(token)',
    scope: 'src',
  })) as SearchPage;
  assert.equal(literal.snapshot, snapshot.signature);
  assert.deepEqual(literal.results, [
    { path: 'src/auth.ts', line: 3, column: 10, preview: 'verifyToken(token);' },
  ]);
  assert.deepEqual(
    ((await callTool(root, 'search', { query: 'VERIFYTOKEN' })) as SearchPage).results,
    []
  );
  const folded = (await callTool(root, 'search', {
    query: 'VERIFYTOKEN',
    caseSensitive: false,
    scope: 'src',
    limit: 1,
  })) as SearchPage;
  assert.equal(folded.results.length, 1);
  assert.equal(folded.nextOffset, 1);
  const rest = (await callTool(root, 'search', {
    query: 'VERIFYTOKEN',
    caseSensitive: false,
    scope: 'src',
    offset: folded.nextOffset,
  })) as SearchPage;
  assert.equal(rest.results.length, 2);
  assert.equal(rest.nextOffset, null);
  assert.deepEqual(
    ((await callTool(root, 'search', { query: 'private-token' })) as SearchPage).results,
    []
  );
  const symbols = (await callTool(root, 'symbols', { scope: 'src/auth.ts' })) as EngineResponse;
  assert.equal(symbols.snapshot, snapshot.signature);
  assert.ok(symbols.definitions?.some((doc) => doc.name === 'authenticate'));
  assert.ok(symbols.definitions?.every((doc) => doc.path === 'src/auth.ts'));
  const filtered = (await callTool(root, 'symbols', {
    query: 'verifyToken',
    scope: 'src/token.ts',
  })) as EngineResponse;
  assert.ok(filtered.definitions?.some((doc) => doc.name === 'verifyToken'));
  for (const [name, args] of [
    ['files', { scope: '../' }],
    ['search', { query: 'token', scope: '/etc' }],
    ['files', { limit: 201 }],
    ['search', { query: '' }],
    ['search', { query: 'token', caseSensitive: 'false' }],
    ['files', { offset: -1 }],
    ['files', { typo: true }],
    ['symbols', { maxTokens: 0 }],
  ] as const)
    await assert.rejects(callTool(root, name, args));
  await assert.rejects(callTool(root, 'search', { query: 'token' }, AbortSignal.abort()));
});

test(
  'watch publishes edits and stops with a complete immutable generation',
  { timeout: 20000 },
  async (t) => {
    const root = cliFixture();
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const controller = new AbortController();
    t.after(() => controller.abort());
    const signatures: string[] = [];
    await watchAnalysis(
      root,
      {},
      (snapshot) => {
        signatures.push(snapshot.signature);
        if (signatures.length === 1)
          fs.appendFileSync(
            path.join(root, 'src/auth.ts'),
            '\nexport function watch_added() { return 1; }\n'
          );
        else if (signatures[0] !== snapshot.signature) controller.abort();
      },
      controller.signal
    );
    assert.ok(signatures.length >= 2);
    assert.notEqual(signatures[0], signatures.at(-1));
    const { directory } = currentGeneration(root);
    assert.match(
      fs.readFileSync(path.join(directory, 'source/src/auth.ts'), 'utf8'),
      /watch_added/
    );
    assert.ok(!fs.existsSync(path.join(root, '.gitshaman/writer.lock')));
  }
);
