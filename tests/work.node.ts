import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import { runWorkCommand, selectWorkRepo, workRepository } from '../scripts/work';

test('work requires exactly one known repository id', () => {
  assert.equal(selectWorkRepo([CURATED_REPOS[0].id]), CURATED_REPOS[0]);
  for (const args of [[], ['missing'], ['linux', 'cpython'], ['../../etc']])
    assert.throws(() => selectWorkRepo(args));
});

for (const exitCode of [0, 1]) {
  test(`work removes its checkout after a child exits ${exitCode}`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-test-'));
    const repo = CURATED_REPOS[0];
    const directory = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
    const unrelated = path.join(root, 'repos', 'unrelated');
    try {
      await fs.mkdir(unrelated, { recursive: true });
      const task = workRepository(
        repo,
        async (env) => {
          assert.equal(env.CODE_INDEX_SKIP_PARSER_CACHE, '1');
          await fs.writeFile(path.join(directory, 'source.c'), 'source');
          await fs.mkdir(path.join(directory, '.index-test'));
          await fs.writeFile(path.join(directory, '.index-test', 'partial'), 'partial');
          await runWorkCommand(['-e', `process.exit(${exitCode})`], env);
        },
        root
      );
      if (exitCode) await assert.rejects(task, /Work command failed/);
      else await task;
      await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
      assert.ok((await fs.stat(unrelated)).isDirectory());
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}

test('work preserves an existing checkout and does not start the job', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-existing-'));
  const repo = CURATED_REPOS[0];
  const directory = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
  try {
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(path.join(directory, 'keep'), 'existing');
    await assert.rejects(
      workRepository(repo, async () => assert.fail('must not start'), root),
      /existing checkout/
    );
    assert.equal(await fs.readFile(path.join(directory, 'keep'), 'utf8'), 'existing');
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
  test(`work stops its active child and cleans up on ${signal}`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-cancel-'));
    const repo = CURATED_REPOS[0];
    const directory = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
    const program = `
    import { workRepository, runWorkCommand } from ${JSON.stringify(new URL('../scripts/work.ts', import.meta.url).href)};
    await workRepository(${JSON.stringify(repo)}, env => {
      return runWorkCommand([
        '-e', 'console.log("ready"); if (!process.env.WORK_TEST_FINISH) setInterval(() => {}, 1000);'
      ], env);
    }, ${JSON.stringify(root)}).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  `;
    const fixture = path.join(root, 'work-fixture.mjs');
    await fs.writeFile(fixture, program);
    await fs.symlink(
      fileURLToPath(new URL('../node_modules', import.meta.url)),
      path.join(root, 'node_modules'),
      'dir'
    );
    const manifest = JSON.parse(
      await fs.readFile(new URL('../package.json', import.meta.url), 'utf8')
    );
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        type: 'module',
        scripts: { work: manifest.scripts.work.replace('scripts/work.ts', 'work-fixture.mjs') },
      })
    );
    const child = spawn('npm', ['run', 'work'], { cwd: root, detached: true });
    let output = '';
    let stderr = '';
    let signalled = false;
    const timeout = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try {
      child.stdout.on('data', (data: Buffer) => {
        output += data.toString();
        if (!signalled && output.includes('ready')) {
          signalled = true;
          process.kill(-child.pid!, signal);
        }
      });
      child.stderr.on('data', (data: Buffer) => {
        stderr += data.toString();
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.notEqual(code, 0, stderr);
      assert.match(stderr, /Work command cancelled/);
      assert.match(output, /Cleaned up/);
      await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
      // Repeat the npm command against the same checkout after interruption.
      const second = spawn('npm', ['run', 'work'], {
        cwd: root,
        env: { ...process.env, WORK_TEST_FINISH: '1' },
        stdio: 'ignore',
      });
      const secondCode = await new Promise<number | null>((resolve, reject) => {
        second.once('error', reject);
        second.once('close', resolve);
      });
      assert.equal(secondCode, 0, 'second npm run work succeeds');
      await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
    } finally {
      clearTimeout(timeout);
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}

for (const exitCode of [0, 1]) {
  test(`work cleans up when process.exit(${exitCode}) skips finally`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'work-exit-'));
    const repo = CURATED_REPOS[0];
    const directory = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
    const program = `
      import fs from 'node:fs';
      import { workRepository } from ${JSON.stringify(new URL('../scripts/work.ts', import.meta.url).href)};
      await workRepository(${JSON.stringify(repo)}, async () => {
        fs.writeFileSync(${JSON.stringify(path.join(directory, 'partial-download'))}, 'partial');
        process.exit(${exitCode});
      }, ${JSON.stringify(root)});
    `;
    const child = spawn(
      process.execPath,
      [
        '--import',
        fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
        '--input-type=module',
        '-e',
        program,
      ],
      { stdio: 'ignore' }
    );
    try {
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(code, exitCode);
      await assert.rejects(fs.stat(directory), { code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
}
