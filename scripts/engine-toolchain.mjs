import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function cargo(args, options = {}) {
  const local = path.join(root, '.cache/cargo/bin/cargo');
  const env = fs.existsSync(local)
    ? {
        ...process.env,
        CARGO_HOME: path.join(root, '.cache/cargo'),
        RUSTUP_HOME: path.join(root, '.cache/rustup'),
      }
    : process.env;
  const result = spawnSync(fs.existsSync(local) ? local : 'cargo', args, {
    cwd: root,
    env,
    stdio: 'inherit',
    ...options,
  });
  if (result.error)
    throw new Error(`Rust toolchain is required to develop the engine: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`cargo ${args.join(' ')} failed (${result.status})`);
}
