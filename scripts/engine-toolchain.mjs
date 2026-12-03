import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function installPagesToolchain() {
  console.log('Installing Rust for Cloudflare Pages (using rust-toolchain.toml).');
  const installer = path.join(root, '.cache/rustup-init.sh');
  fs.mkdirSync(path.dirname(installer), { recursive: true });
  const env = {
    ...process.env,
    CARGO_HOME: path.join(root, '.cache/cargo'),
    RUSTUP_HOME: path.join(root, '.cache/rustup'),
  };
  for (const [command, args] of [
    ['curl', ['--proto', '=https', '--tlsv1.2', '-fsSL', 'https://sh.rustup.rs', '-o', installer]],
    ['sh', [installer, '-y', '--no-modify-path', '--default-toolchain', 'none']],
  ]) {
    const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit' });
    if (result.error || result.status !== 0) {
      throw new Error(
        `Rust installation failed: ${command}: ${result.error?.message ?? result.status}`
      );
    }
  }
}

export function cargo(args, options = {}) {
  const local = path.join(root, '.cache/cargo/bin/cargo');
  const pages = ['1', 'true', 'yes'].includes(process.env.CF_PAGES?.trim().toLowerCase());
  if (
    pages &&
    !fs.existsSync(local) &&
    spawnSync('cargo', ['--version'], { cwd: root, stdio: 'ignore' }).error?.code === 'ENOENT'
  ) {
    installPagesToolchain();
  }
  const env = fs.existsSync(local)
    ? {
        ...process.env,
        CARGO_HOME: path.join(root, '.cache/cargo'),
        RUSTUP_HOME: path.join(root, '.cache/rustup'),
        PATH: `${path.dirname(local)}${path.delimiter}${process.env.PATH ?? ''}`,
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
