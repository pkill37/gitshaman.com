import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import syncFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { ensureRepoLauncher, repoPythonEnv } from '../scripts/android-repo-tool';
import { assertAndroidDiskSpace, createRepoCommandRunner } from '../scripts/android-repo';
import { isAndroidExcludedProject } from '../src/lib/android/workspace';

test('external and prebuilts exclusions match project path boundaries', () => {
  for (const mount of [
    'external',
    'external/libfoo',
    'external/nested/libfoo',
    'prebuilts',
    'prebuilts/clang',
    'prebuilts/nested/toolchain',
    'kernel/prebuilts',
    'kernel/prebuilts/6.18/arm64',
    'kernel/prebuilts/common-modules/virtual-device/mainline/arm64',
  ])
    assert.equal(isAndroidExcludedProject(mount), true);
  for (const mount of [
    'externality/libfoo',
    'prebuilts-extra/clang',
    'frameworks/base',
    'vendor/external/libfoo',
    'vendor/prebuilts/clang',
    'kernel/common',
    'kernel/configs',
    'kernel/prebuilts-extra/arm64',
  ])
    assert.equal(isAndroidExcludedProject(mount), false);
});

test('Android checks available disk space before starting repo or downloading its launcher', async (t) => {
  const floor = 20 * 1024 ** 3;
  let available = floor - 4096;
  t.mock.method(syncFs, 'statfsSync', () => ({ bavail: available / 4096, bsize: 4096 }));
  const runner = createRepoCommandRunner(
    async () => assert.fail('low disk must not download the launcher'),
    async () => assert.fail('low disk must not start repo')
  );
  for (const command of ['init', 'sync'])
    await assert.rejects(runner([command], '/checkout'), /20 GiB.*larger volume/);
  available = floor;
  assert.doesNotThrow(() => assertAndroidDiskSpace('/checkout'));
});

test('repo disk-full output is streamed and reported with recovery instructions', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-disk-full-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(root, 'repo'),
    '#!/bin/sh\nprintf "fatal: No space left on device\\n" >&2\nexit 1\n',
    { mode: 0o755 }
  );
  const originalPath = process.env.PATH;
  process.env.PATH = root;
  t.after(() => {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
  });
  const runner = createRepoCommandRunner(undefined, undefined, () => {});
  await assert.rejects(runner(['sync'], root), /ran out of disk space.*larger volume/);
});

const bytes = Buffer.from('#!/usr/bin/env python3\nprint("launcher fixture")\n');
const checksum = createHash('sha256').update(bytes).digest('hex');

test('missing repo downloads its launcher once, reuses it and repairs a corrupt cache', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-launcher-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let downloads = 0;
  const download: typeof fetch = async (url) => {
    downloads++;
    assert.match(
      String(url),
      /^https:\/\/gerrit\.googlesource\.com\/git-repo\/\+\/[a-f0-9]{40}\/repo\?format=TEXT$/
    );
    return new Response(bytes.toString('base64'));
  };
  const launcher = await ensureRepoLauncher(root, download, checksum);
  assert.deepEqual(await fs.readFile(launcher), bytes);
  assert.equal(await ensureRepoLauncher(root, download, checksum), launcher);
  assert.equal(downloads, 1);
  await fs.writeFile(launcher, 'corrupted');
  await ensureRepoLauncher(root, download, checksum);
  assert.equal(downloads, 2);
  assert.deepEqual(await fs.readFile(launcher), bytes);
  assert.deepEqual(await fs.readdir(path.dirname(launcher)), ['repo']);
});

test('launcher download rejects HTTP errors and checksum mismatches without publishing files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-launcher-error-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await assert.rejects(
    ensureRepoLauncher(root, async () => new Response(null, { status: 503 }), checksum),
    /HTTP 503/
  );
  await assert.rejects(
    ensureRepoLauncher(
      root,
      async () => new Response(Buffer.from('wrong').toString('base64')),
      checksum
    ),
    /checksum mismatch/
  );
  assert.deepEqual(await fs.readdir(root), []);
});

test('repo command falls back to Python and the cached official launcher only for ENOENT', async () => {
  const calls: string[][] = [];
  const runner = createRepoCommandRunner(
    async () => '/cache/official-repo',
    async (command, args, cwd) => {
      calls.push([command, ...args, cwd]);
      if (command === 'repo') throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    },
    () => {}
  );
  await runner(['sync', '--fail-fast'], '/checkout');
  assert.deepEqual(calls, [
    ['repo', 'sync', '--fail-fast', '/checkout'],
    ['python3', '/cache/official-repo', 'sync', '--fail-fast', '/checkout'],
  ]);
  const failed = createRepoCommandRunner(
    async () => assert.fail('must not bootstrap after sync failure'),
    async () => {
      throw new Error('repo sync failed (1)');
    },
    () => {}
  );
  await assert.rejects(failed(['sync'], '/checkout'), /repo sync failed/);
});

test('installed repo is used without downloading a launcher', async () => {
  const calls: string[] = [];
  const runner = createRepoCommandRunner(
    async () => assert.fail('must use installed repo'),
    async (command) => {
      calls.push(command);
    },
    () => {}
  );
  await runner(['init'], '/checkout');
  assert.deepEqual(calls, ['repo']);
});

test('repo Python ignores macOS command and local-manifest sidecars without hiding source files', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'repo-python-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const commands = path.join(root, 'subcmds');
  await fs.mkdir(commands);
  for (const marker of ['main.py', 'project.py', 'git_config.py'])
    await fs.writeFile(path.join(root, marker), '');
  await fs.writeFile(
    path.join(commands, '__init__.py'),
    [
      'import importlib, os',
      'for name in os.listdir(os.path.dirname(__file__)):',
      '    if name.endswith(".py") and name != "__init__.py":',
      '        importlib.import_module(__name__ + "." + name[:-3])',
    ].join('\n')
  );
  await fs.writeFile(path.join(commands, 'sync.py'), 'loaded = True');
  await fs.writeFile(path.join(commands, '._sync.py'), Buffer.from([0, 1, 2]));
  const manifests = path.join(root, '.repo', 'local_manifests');
  await fs.mkdir(manifests, { recursive: true });
  await fs.writeFile(path.join(manifests, 'gitshaman-lock.xml'), '<manifest/>');
  await fs.writeFile(path.join(manifests, '._gitshaman-lock.xml'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(manifests, '.DS_Store'), Buffer.from([0, 1, 2]));
  const hooks = path.join(root, '.repo', 'repo', 'hooks');
  await fs.mkdir(hooks, { recursive: true });
  await fs.writeFile(path.join(hooks, 'commit-msg'), 'hook');
  await fs.writeFile(path.join(hooks, '._commit-msg'), Buffer.from([0, 1, 2]));
  await fs.writeFile(path.join(root, '._keep'), 'metadata in an unrelated directory');
  const result = spawnSync(
    'python3',
    [
      '-c',
      [
        'import os, subcmds, subcmds.sync',
        'assert subcmds.sync.loaded',
        'assert "._sync.py" not in os.listdir("subcmds")',
        'assert b"._sync.py" not in os.listdir(b"subcmds")',
        'assert "._keep" in os.listdir(".")',
        'assert os.path.exists("subcmds/._sync.py")',
        'import xml.etree.ElementTree as ET',
        'assert os.listdir(".repo/local_manifests") == ["gitshaman-lock.xml"]',
        'for name in os.listdir(".repo/local_manifests"):',
        '    ET.parse(os.path.join(".repo/local_manifests", name))',
        'assert os.listdir(".repo/repo/hooks") == ["commit-msg"]',
        'assert os.path.exists(".repo/local_manifests/._gitshaman-lock.xml")',
      ].join('\n'),
    ],
    { cwd: root, encoding: 'utf8', env: repoPythonEnv() }
  );
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stderr}`);
});
