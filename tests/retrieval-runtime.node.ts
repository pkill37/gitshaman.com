import assert from 'node:assert/strict';
import { test } from 'node:test';
import { identifierTerms, QueryRuntime } from '../packages/engine/src/retrieval';

test('shared retrieval splits identifiers and rejects malformed binary postings', () => {
  assert.deepEqual(identifierTerms('verifyHTTPToken foo_bar'), [
    'verifyhttptoken',
    'verify',
    'http',
    'token',
    'foo_bar',
    'foo',
    'bar',
  ]);
  const runtime = new QueryRuntime();
  assert.deepEqual(runtime.terms({ query: 'where is verifyHTTPToken' }), [
    'http',
    'token',
    'verify',
    'verifyhttptoken',
  ]);
  const valid = Buffer.concat([
    Buffer.from('GSP2'),
    Buffer.from([1, 1, 120, 1, 2, 105, 100, 130, 1]),
  ]);
  assert.deepEqual({ ...runtime.decode(valid) }, { x: [['id', 130]] });
  for (const invalid of [
    Buffer.from('bad'),
    valid.subarray(0, -1),
    Buffer.concat([valid, Buffer.from([0])]),
    Buffer.concat([Buffer.from('GSP2'), Buffer.from([255, 255, 255, 255, 255])]),
  ])
    assert.throws(() => runtime.decode(invalid));
});
