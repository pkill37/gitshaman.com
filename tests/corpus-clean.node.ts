import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const script = path.resolve('scripts/clean-corpus.mjs');

test('corpus cleanup previews, preserves source, skips running builds, and removes generated output', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-clean-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const revision = path.join(root, 'repos/owner/repo/v1');
  const running = path.join(root, 'repos/owner/other/v1');
  const project = path.join(revision, 'android/snapshots/snapshot/projects/framework');
  for (const dir of [revision, running, project]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(revision, 'repo-manifest.json'),
    JSON.stringify({ tree: [{ name: '.index-source' }, { name: 'engine' }] })
  );
  fs.writeFileSync(path.join(running, 'repo-manifest.json'), JSON.stringify({ tree: [] }));
  fs.writeFileSync(
    path.join(running, 'repo-index-status.json'),
    JSON.stringify({ status: 'running' })
  );
  for (const dir of [
    path.join(revision, '.index-abc123/blocks'),
    path.join(revision, '.index-source'),
    path.join(revision, 'engine'),
    path.join(project, '.index-def456/blocks'),
    path.join(project, 'tree'),
    path.join(running, '.index-ghi789/blocks'),
  ])
    fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(revision, 'code-index.sqlite'), 'index');
  fs.writeFileSync(path.join(project, 'code-index.sqlite'), 'index');
  fs.writeFileSync(path.join(revision, 'engine/source.c'), 'source');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'keep'), 'source');
  fs.symlinkSync(outside, path.join(revision, '.index-xyz123'));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  const preview = run();
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /Would remove .*\.index-abc123/);
  assert.match(preview.stderr, /marked running/);
  assert.ok(fs.existsSync(path.join(revision, 'code-index.sqlite')));
  const clean = run('--apply');
  assert.equal(clean.status, 0, clean.stderr);
  for (const target of [
    path.join(revision, '.index-abc123'),
    path.join(project, '.index-def456'),
    path.join(revision, 'code-index.sqlite'),
    path.join(project, 'code-index.sqlite'),
  ])
    assert.equal(fs.existsSync(target), false);
  for (const target of [
    path.join(revision, '.index-source'),
    path.join(revision, 'engine/source.c'),
    path.join(revision, 'repo-manifest.json'),
    path.join(project, 'tree'),
    path.join(running, '.index-ghi789'),
    path.join(outside, 'keep'),
  ])
    assert.ok(fs.existsSync(target));
  assert.ok(fs.lstatSync(path.join(revision, '.index-xyz123')).isSymbolicLink());
  const stale = run('--apply', '--repo=owner/other', '--ignore-running');
  assert.equal(stale.status, 0, stale.stderr);
  assert.equal(fs.existsSync(path.join(running, '.index-ghi789')), false);
});

test('staging-only cleanup keeps completed indexes and rejects unsafe cache selection', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-clean-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const revision = path.join(root, 'repos/owner/repo/v1');
  fs.mkdirSync(path.join(revision, '.index-abc123'), { recursive: true });
  fs.mkdirSync(path.join(revision, 'engine/.code-map-def456'), { recursive: true });
  fs.writeFileSync(
    path.join(revision, 'engine/manifest.json'),
    JSON.stringify({ version: 3, extractor: 'tree-sitter-v2.1' })
  );
  fs.writeFileSync(path.join(revision, 'repo-manifest.json'), JSON.stringify({ tree: [] }));
  fs.writeFileSync(path.join(revision, 'code-index.sqlite'), 'index');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8' });
  const result = run('--apply', '--staging-only');
  assert.equal(result.status, 0, result.stderr);
  assert.ok(fs.existsSync(path.join(revision, 'code-index.sqlite')));
  assert.ok(fs.existsSync(path.join(revision, 'engine')));
  assert.equal(fs.existsSync(path.join(revision, '.index-abc123')), false);
  assert.equal(fs.existsSync(path.join(revision, 'engine/.code-map-def456')), false);
  assert.notEqual(run('--repo=owner/repo', '--include-cache').status, 0);
  assert.notEqual(run('--repo=../repo').status, 0);
});
