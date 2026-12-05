import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSymbolsInFile } from '../src/lib/cross-reference';

test('Linux syscall wrappers are jumpable function definitions', () => {
  const source = `#include <linux/syscalls.h>

SYSCALL_DEFINE3(getdents, unsigned int, fd,
               struct linux_dirent __user *, dirent,
               unsigned int, count)
{
  return 0;
}
`;
  const symbols = findSymbolsInFile(source, 'fs/readdir.c');
  assert.ok(
    symbols.some(
      (symbol) =>
        symbol.name === 'getdents' &&
        symbol.type === 'function' &&
        symbol.isDefinition &&
        symbol.line === 3
    )
  );
});
