import assert from 'node:assert/strict';
import { test } from 'node:test';
import { graphFromResponse, layoutEntityGraph } from '../src/lib/entity-graph';
import type { EngineDocument, EngineCall, EngineResponse } from '../packages/engine/src/types';
const doc = (id: string, path: string): EngineDocument => ({
  id,
  path,
  name: 'helper',
  qualifiedName: 'helper',
  scope: '',
  kind: 'function_definition',
  language: 'c',
  startLine: 1,
  endLine: 2,
  startByte: 0,
  endByte: 20,
  signature: 'int helper(void)',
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
  name: 'helper',
  expression: 'helper',
  scope: '',
  candidates: [],
  evidence: 'syntax: lexical scope',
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
  const layout = layoutEntityGraph(graph);
  assert.ok(layout.width > 0 && layout.height > 0);
  assert.ok(layout.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
  assert.ok(layout.edges.every((edge) => edge.points.length > 1));
  assert.deepEqual(
    layoutEntityGraph(graph),
    layout,
    'layout is deterministic across identical input'
  );
});
