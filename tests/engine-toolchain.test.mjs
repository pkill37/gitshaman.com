import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

test(
  'Pages bootstraps missing Cargo once and reuses the local toolchain',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'engine-toolchain-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'bin'));
    fs.copyFileSync(
      'scripts/engine-toolchain.mjs',
      path.join(root, 'scripts/engine-toolchain.mjs')
    );
    const executable = (name, source) =>
      fs.writeFileSync(path.join(root, name), `#!/bin/sh\n${source}\n`, { mode: 0o755 });
    executable(
      'bin/curl',
      `
echo curl >> "$TEST_ROOT/calls"
while [ "$1" != '-o' ]; do shift; done
/bin/cp "$TEST_ROOT/installer" "$2"
`
    );
    executable('bin/sh', 'exec /bin/sh "$@"');
    executable(
      'installer',
      `
echo "install:$*" >> "$TEST_ROOT/calls"
/bin/mkdir -p "$CARGO_HOME/bin"
/bin/cp "$TEST_ROOT/fake-cargo" "$CARGO_HOME/bin/cargo"
`
    );
    executable(
      'fake-cargo',
      `
echo "cargo:$*:$CARGO_HOME:$RUSTUP_HOME:$PATH" >> "$TEST_ROOT/calls"
`
    );
    const env = { ...process.env, PATH: path.join(root, 'bin'), TEST_ROOT: root, CF_PAGES: '1' };
    const run = () =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { cargo } from './scripts/engine-toolchain.mjs';
    cargo(['build', '--locked', '--release']);
    cargo(['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown']);
  `,
        ],
        { cwd: root, env, encoding: 'utf8' }
      );

    // Ordinary development still requires an explicitly installed Rust toolchain.
    env.CF_PAGES = '0';
    const missing = run();
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /Rust toolchain is required/);
    assert.equal(fs.existsSync(path.join(root, 'calls')), false);

    env.CF_PAGES = '1';
    const installed = run();
    assert.equal(installed.status, 0, installed.stderr);
    const cached = run();
    assert.equal(cached.status, 0, cached.stderr);
    const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8').trim().split('\n');
    assert.equal(calls.filter((line) => line === 'curl').length, 1);
    assert.ok(calls.includes('install:-y --no-modify-path --default-toolchain none'));
    const builds = calls.filter((line) => line.startsWith('cargo:'));
    assert.equal(builds.length, 4);
    assert.ok(builds.some((line) => line.includes('--target wasm32-unknown-unknown')));
    for (const line of builds) {
      assert.ok(
        line.includes(`:${root}/.cache/cargo:${root}/.cache/rustup:${root}/.cache/cargo/bin:`)
      );
    }
  }
);

test(
  'Pages stops when the Rust installer download fails',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'engine-toolchain-failure-'))
    );
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'scripts'));
    fs.mkdirSync(path.join(root, 'bin'));
    fs.copyFileSync(
      'scripts/engine-toolchain.mjs',
      path.join(root, 'scripts/engine-toolchain.mjs')
    );
    fs.writeFileSync(path.join(root, 'bin/curl'), '#!/bin/sh\nexit 22\n', { mode: 0o755 });
    const result = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
    import { cargo } from './scripts/engine-toolchain.mjs';
    cargo(['build']);
  `,
      ],
      {
        cwd: root,
        env: { ...process.env, PATH: path.join(root, 'bin'), CF_PAGES: '1' },
        encoding: 'utf8',
      }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Rust installation failed: curl: 22/);
  }
);
