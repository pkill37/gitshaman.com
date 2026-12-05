import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
const result = spawnSync('make', ['-C', 'indexer', `-j${Math.min(4, os.availableParallelism())}`], {
  stdio: 'inherit',
});
if (result.error || result.status !== 0)
  throw new Error(
    `C indexer build failed: ${result.error?.message ?? result.status}. Install a C99 compiler and make.`
  );
const directory = path.resolve('packages/engine/dist');
fs.mkdirSync(directory, { recursive: true });
const executable = 'gitshaman-indexer';
fs.copyFileSync(`indexer/build/${executable}`, path.join(directory, executable));
fs.chmodSync(path.join(directory, executable), 0o755);
