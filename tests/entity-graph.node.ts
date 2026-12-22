import assert from 'node:assert/strict';
import { test } from 'node:test';
import { QueryRuntime } from '../packages/engine/src/retrieval';
import { graphFromLegacyIndex, graphFromResponse } from '../src/lib/entity-graph';
import initSqlJs from 'sql.js';
import type { CodeIndexDatabaseLike } from '../src/lib/code-index';
import type { EngineDocument, EngineCall, EngineResponse } from '../packages/engine/src/types';
const doc = (id: string, path: string): EngineDocument => ({
  id,
  path,
  name: 'Record',
  qualifiedName: 'Record',
  scope: '',
  kind: 'struct_specifier',
  language: 'c',
  startLine: 1,
  endLine: 2,
  startByte: 0,
  endByte: 20,
  signature: 'struct Record',
  parentId: null,
  contentHash: 'hash',
  length: 4,
  exported: true,
});
const call = (source: string, target: string | null, line: number): EngineCall => ({
  source,
  target,
  line,
  path: 'a.c',
  byte: line * 10,
  name: 'Record',
  expression: 'helper',
  scope: '',
  candidates: [],
  evidence: 'syntax: lexical scope',
});
test('legacy FreeRTOS types remain visible and searchable without including routines', async () => {
  const SQL = await initSqlJs();
  const db = new SQL.Database() as unknown as CodeIndexDatabaseLike & {
    run(sql: string): void;
    close(): void;
  };
  try {
    db.run(`
      CREATE TABLE Files (Id INTEGER PRIMARY KEY, Path TEXT);
      CREATE TABLE Symbols (
        Id INTEGER PRIMARY KEY, FileId INTEGER, Name TEXT, Kind TEXT,
        Language TEXT, Signature TEXT, StartLine INTEGER, IsDefinition INTEGER
      );
      INSERT INTO Files VALUES (1, 'queue.c'), (2, 'tasks.c');
      INSERT INTO Symbols VALUES
        (1, 1, 'Queue_t', 'type', 'c-family', NULL, 140, 1),
        (2, 2, 'TCB_t', 'typedef', 'c-family', NULL, 400, 1),
        (3, 1, 'xQueueSend', 'function', 'c-family', NULL, 500, 1),
        (4, 1, 'queueSEND_TO_BACK', 'macro', 'c-family', NULL, 50, 1);
    `);
    const index = { db, version: 4, fileCount: 2, buildSignature: 'legacy-freertos' };
    const graph = graphFromLegacyIndex(index, '');
    assert.deepEqual(
      graph.nodes.map((node) => [node.name, node.kind, node.line]),
      [
        ['Queue_t', 'type', 140],
        ['TCB_t', 'type', 400],
      ]
    );
    assert.equal(graph.complete, true);
    assert.deepEqual(graphFromLegacyIndex(index, 'queue.c Queue_t').nodes, [graph.nodes[0]]);
    assert.equal(graphFromLegacyIndex(index, 'missing').nodes.length, 0);
  } finally {
    db.close();
  }
});
test('entity graphs preserve symbol identities and only draw resolved endpoints, including self recursion', () => {
  const response: EngineResponse = {
    version: 2,
    snapshot: 'fixture',
    complete: true,
    durationMs: 0,
    results: [],
    context: '',
    tokens: 0,
    tokenizer: 'cl100k_base',
    unresolvedCalls: 1,
    definitions: [doc('a', 'a.c'), doc('b', 'b.c'), doc('isolated', 'isolated.c')],
    calls: [
      call('a', 'b', 2),
      call('a', 'b', 3),
      call('a', 'b', 3),
      call('a', null, 4),
      call('a', 'missing', 5),
      call('b', 'b', 6),
    ],
  };
  const graph = graphFromResponse(response);
  assert.equal(graph.nodes.length, 3);
  assert.equal(graph.edges.length, 2);
  assert.equal(graph.edges[0].sites.length, 2);
  assert.ok(graph.edges.every((edge) => edge.source !== 'isolated' && edge.target !== 'isolated'));
});

test('entity graphs exclude routines, aliases, enums, interfaces and continuation chunks', () => {
  const definitions = [
    doc('struct', 'record.c'),
    { ...doc('class', 'record.cpp'), kind: 'class_specifier' },
    {
      ...doc('nested', 'record.cpp'),
      kind: 'class_specifier',
      scope: 'Outer',
      qualifiedName: 'Outer::Record',
    },
    ...[
      'function_definition',
      'method_definition',
      'type_alias_declaration',
      'enum_specifier',
      'interface_declaration',
      'text',
    ].map((kind) => ({ ...doc(kind, 'record.c'), kind })),
    { ...doc('chunk', 'record.c'), parentId: 'struct' },
  ];
  const response = new QueryRuntime().entities({
    request: { query: '*', mode: 'entities', entityFilter: 'records' },
    documents: definitions,
    edges: [],
    postings: {},
    documentCount: 100,
    averageLength: 1,
  });
  assert.deepEqual(
    graphFromResponse(response).nodes.map((node) => node.id),
    ['class', 'nested', 'struct']
  );
  assert.equal(response.totalEntities, 3);
  assert.equal(response.complete, true);
});

test('record filtering happens before the limit and counts only matching entities', () => {
  const documents = [
    ...Array.from({ length: 100 }, (_, i) => ({
      ...doc(`function${i}`, 'a.c'),
      kind: 'function_definition',
    })),
    ...Array.from({ length: 3 }, (_, i) => doc(`record${i}`, 'z.c')),
  ];
  const runtime = new QueryRuntime();
  const input = { documents, edges: [], postings: {}, documentCount: 103, averageLength: 1 };
  const overview = runtime.entities({
    ...input,
    request: { query: '*', entityFilter: 'records', limit: 2 },
  });
  assert.equal(overview.definitions?.length, 2);
  assert.equal(overview.totalEntities, 3);
  assert.equal(overview.complete, false);
  const search = runtime.entities({ ...input, request: { query: 'z.c', entityFilter: 'records' } });
  assert.equal(search.definitions?.length, 3);
  assert.equal(search.totalEntities, 3);
  assert.equal(search.complete, true);
});
