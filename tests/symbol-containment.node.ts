import assert from 'node:assert/strict';
import { test } from 'node:test';
import { symbolContainment } from '../src/lib/symbol-containment';

const doc = (id: string, qualifiedName: string, scope: string, kind: string, path = 'a.cpp') => ({
  id,
  qualifiedName,
  scope,
  kind,
  path,
  startLine: 1,
});
test('enclosing type links respect scopes, files and ambiguous type names', () => {
  const docs = [
    doc('a', 'App::Device', 'App', 'class_specifier'),
    doc('method', 'App::Device::run', 'App::Device', 'function_definition'),
    doc('nested', 'App::Device::State', 'App::Device', 'struct_specifier'),
    doc('other', 'App::Device::run', 'App::Device', 'function_definition', 'other.cpp'),
    doc('amb1', 'App::Other', 'App', 'class_specifier'),
    doc('amb2', 'App::Other', 'App', 'class_specifier'),
    doc('ambMethod', 'App::Other::run', 'App::Other', 'function_definition'),
    doc('function', 'App::helper', 'App', 'function_definition'),
  ];
  assert.deepEqual(
    symbolContainment(docs).map(({ source, target }) => [source, target]),
    [
      ['a', 'method'],
      ['a', 'nested'],
    ]
  );
});
