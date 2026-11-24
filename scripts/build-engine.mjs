import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { cargo } from './engine-toolchain.mjs';
const wasm = process.argv.includes('--wasm');
cargo([
  'build',
  '--locked',
  '--release',
  ...(wasm
    ? ['--no-default-features', '--lib', '--target', 'wasm32-unknown-unknown']
    : ['--bin', 'gitshaman-engine']),
]);
const directory = path.resolve('packages/engine/dist');
fs.mkdirSync(directory, { recursive: true });
const executable = process.platform === 'win32' ? 'gitshaman-engine.exe' : 'gitshaman-engine';
fs.copyFileSync(
  wasm
    ? 'target/wasm32-unknown-unknown/release/gitshaman_engine.wasm'
    : `target/release/${executable}`,
  path.join(directory, wasm ? 'engine.wasm' : executable)
);

if (wasm) {
  const publicDirectory = path.resolve('public/engine');
  fs.mkdirSync(publicDirectory, { recursive: true });
  fs.copyFileSync(path.join(directory, 'engine.wasm'), path.join(publicDirectory, 'engine.wasm'));
  await build({
    entryPoints: ['packages/engine/src/worker.ts'],
    outfile: path.join(publicDirectory, 'worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
}
