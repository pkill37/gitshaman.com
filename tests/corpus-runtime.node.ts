import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import Database from 'better-sqlite3';
import { pathToFileURL } from 'node:url';
import { CODE_INDEX_VERSION } from '../src/lib/code-index';
import { corpusRuntime, isMacMetadataPath, positiveIntegerEnv } from '../scripts/corpus-runtime';
import { runIndexCommand } from '../scripts/process-group';
import { buildFileTree, CURATED_REPOS, inspectRepoCorpusState } from '../scripts/download-repos';
import { getCorpusBuildSignature } from '../scripts/corpus-manifest';

test('repository scans exclude metadata files and directories at every level', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, '._directory'));
  for (const file of ['main.py', '._main.py', '.DS_Store'])
    fs.writeFileSync(path.join(root, 'src', file), 'content');
  fs.writeFileSync(path.join(root, '._directory', 'hidden.py'), 'content');
  assert.deepEqual(buildFileTree(root), [
    {
      name: 'src',
      path: 'src',
      type: 'directory',
      children: [{ name: 'main.py', path: 'src/main.py', type: 'file' }],
    },
  ]);
  assert.equal(isMacMetadataPath('src/._folder/main.py'), true);
  assert.equal(isMacMetadataPath('src\\._folder\\main.py'), true);
  assert.equal(isMacMetadataPath('src/.config/main.py'), false);
  fs.writeFileSync(path.join(root, 'src', 'asset.PNG'), 'binary asset');
  let pruned = 0;
  const tree = buildFileTree(root, '', { pruneBinaries: true, onPruned: () => pruned++ });
  assert.equal(pruned, 1);
  assert.equal(fs.existsSync(path.join(root, 'src', 'asset.PNG')), false);
  assert.equal(tree[0].children?.length, 1);
});

test('unfinished and corrupt index status markers require a retry without downloading sources', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-state-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = CURATED_REPOS[0];
  const signature = getCorpusBuildSignature(config, []);
  fs.mkdirSync(path.join(root, 'engine'));
  fs.writeFileSync(
    path.join(root, 'repo-manifest.json'),
    JSON.stringify({ tree: [], buildSignature: signature })
  );
  fs.writeFileSync(
    path.join(root, 'engine/manifest.json'),
    JSON.stringify({ version: 2, extractor: 'tree-sitter-v2.1', entities: {}, signature })
  );
  fs.mkdirSync(path.join(root, 'engine/code-map'));
  fs.writeFileSync(
    path.join(root, 'engine/code-map/manifest.json'),
    JSON.stringify({ version: 2, signature, chunks: [] })
  );
  const db = new Database(path.join(root, 'code-index.sqlite'));
  db.exec(
    'CREATE TABLE Metadata(Version INTEGER, BuildSignature TEXT, Branch TEXT, FileCount INTEGER)'
  );
  db.prepare('INSERT INTO Metadata VALUES (?, ?, ?, ?)').run(
    CODE_INDEX_VERSION,
    signature,
    config.revision,
    0
  );
  db.close();
  assert.deepEqual(await inspectRepoCorpusState(root, config), {
    sourceCurrent: true,
    indexCurrent: true,
  });
  for (const marker of [
    'invalid json',
    JSON.stringify({ signature, status: 'running' }),
    JSON.stringify({ signature: 'stale', status: 'complete' }),
  ]) {
    fs.writeFileSync(path.join(root, 'repo-index-status.json'), marker);
    assert.deepEqual(await inspectRepoCorpusState(root, config), {
      sourceCurrent: true,
      indexCurrent: false,
    });
  }
  fs.writeFileSync(
    path.join(root, 'repo-index-status.json'),
    JSON.stringify({ signature, status: 'complete' })
  );
  assert.equal((await inspectRepoCorpusState(root, config)).indexCurrent, true);
  const enginePath = path.join(root, 'engine/manifest.json');
  const engine = JSON.parse(fs.readFileSync(enginePath, 'utf8'));
  fs.mkdirSync(path.join(root, 'engine/packs'));
  for (const hash of ['a'.repeat(64), 'b'.repeat(64)])
    fs.writeFileSync(path.join(root, 'engine/packs', hash), 'fixture');
  engine.version = 3;
  engine.packs = { ab: { data: 'a'.repeat(64), index: { hash: 'b'.repeat(64), size: 2 } } };
  fs.writeFileSync(enginePath, JSON.stringify(engine));
  assert.equal((await inspectRepoCorpusState(root, config)).indexCurrent, true);
  engine.packs = {};
  fs.writeFileSync(enginePath, JSON.stringify(engine));
  assert.equal((await inspectRepoCorpusState(root, config)).indexCurrent, false);
});

test('runtime configuration rejects malformed concurrency and respects explicit overrides', () => {
  const names = ['CODE_INDEX_CONCURRENCY', 'REPO_DOWNLOAD_CONCURRENCY', 'CODE_INDEX_TIMEOUT_MS'];
  const previous = names.map((name) => process.env[name]);
  try {
    for (const invalid of ['1foo', '1.5', '0', '-1', 'Infinity']) {
      process.env.CODE_INDEX_CONCURRENCY = invalid;
      assert.throws(() => positiveIntegerEnv('CODE_INDEX_CONCURRENCY', 1), /positive integer/);
    }
    Object.assign(process.env, {
      CODE_INDEX_CONCURRENCY: '3',
      REPO_DOWNLOAD_CONCURRENCY: '4',
      CODE_INDEX_TIMEOUT_MS: '1000',
    });
    const config = corpusRuntime();
    assert.equal(config.concurrency, 3);
    assert.equal(config.downloadConcurrency, 4);
    assert.equal(config.timeoutMs, 1000);
  } finally {
    names.forEach((name, i) => {
      if (previous[i] === undefined) delete process.env[name];
      else process.env[name] = previous[i];
    });
  }
});

test('worker subprocess forwards progress and rejects failed commands', async () => {
  let output = '';
  const options = {
    command: process.execPath,
    timeoutMs: 5000,
    log: (message: string) => {
      output += message;
    },
  };
  await runIndexCommand({ ...options, args: ['-e', 'console.log("progress")'] });
  assert.match(output, /progress/);
  await assert.rejects(
    runIndexCommand({
      ...options,
      args: ['-e', 'console.error("failed export"); process.exit(2)'],
    }),
    /failed export/
  );
});

test('worker timeout rejects a hung index rather than holding the queue forever', async () => {
  const started = Date.now();
  await assert.rejects(
    runIndexCommand({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      timeoutMs: 100,
      log: () => undefined,
    }),
    /timeout/
  );
  assert.ok(Date.now() - started < 5000);
});

test(
  'corpus sync reports timings, fails on worker errors, and retries cached source',
  { skip: process.platform === 'win32' },
  (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-sync-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const config = CURATED_REPOS.find(
      (repo) => !repo.androidWorkspace && /^[0-9a-f]{40}$/i.test(repo.revision)
    )!;
    fs.mkdirSync(path.join(root, 'bin'));
    fs.symlinkSync(path.resolve('scripts'), path.join(root, 'scripts'), 'dir');
    fs.symlinkSync(path.resolve('node_modules'), path.join(root, 'node_modules'), 'dir');
    fs.mkdirSync(path.join(root, 'src/curated'), { recursive: true });
    fs.cpSync(
      path.resolve('src/curated/android-locks'),
      path.join(root, 'src/curated/android-locks'),
      { recursive: true }
    );
    const git = path.join(root, 'bin/git');
    fs.writeFileSync(
      git,
      `#!${process.execPath}\nconst fs = require('node:fs');
fs.appendFileSync(process.env.FIXTURE_GIT_LOG, 'git\\n');
if (process.argv.includes('checkout')) {
  fs.writeFileSync('main.py', 'def hello(): return 42\\n');
  fs.writeFileSync('._main.py', 'metadata');
  fs.writeFileSync('image.PNG', 'binary');
}
if (process.argv.includes('rev-parse')) console.log('a'.repeat(40));
`
    );
    fs.chmodSync(git, 0o755);
    const reportPath = path.join(root, 'report.json');
    const gitLog = path.join(root, 'git.log');
    const engine =
      process.env.GITSHAMAN_INDEXER || path.resolve('packages/engine/dist/gitshaman-indexer');
    const run = (binary = engine, reindex = true, shared = false) =>
      spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          ...(shared
            ? [
                '--input-type=module',
                '-e',
                `const { syncRepositories } = await import(${JSON.stringify(pathToFileURL(path.resolve('scripts/download-repos.ts')).href)}); await syncRepositories([${JSON.stringify(config)}], { reindex: ${reindex} });`,
              ]
            : [
                path.resolve('scripts/download-repos.ts'),
                `--only=${config.owner}/${config.repo}`,
                ...(reindex ? ['--reindex'] : []),
              ]),
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
            FIXTURE_GIT_LOG: gitLog,
            GITSHAMAN_INDEXER: binary,
            CODE_INDEX_STATS_PATH: reportPath,
            TSX_TSCONFIG_PATH: path.resolve('tsconfig.json'),
            CODE_INDEX_CONCURRENCY: '1',
            CODE_INDEX_TIMEOUT_MS: '30000',
            EXPLORAR_SKIP_SEMANTIC_ENRICHMENT: '1',
          },
        }
      );
    const first = run();
    assert.equal(first.status, 0, first.stderr || first.stdout);
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(report.repoCount, 1);
    assert.equal(report.failures.length, 0);
    assert.equal(report.repos[0].fileCount, 1);
    assert.ok(report.downloads[0].timings.cloneMs >= 0);
    assert.ok(report.repos[0].timings.publishMs >= 0);
    assert.ok(report.wallDurationMs >= report.repos[0].durationMs);
    const gitCalls = fs.readFileSync(gitLog, 'utf8');
    const directory = path.join(root, 'repos', config.owner, config.repo, config.revision);
    const manifestPath = path.join(directory, 'repo-manifest.json');
    const sourceManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    // Simulate an older combined signature with no separate source identity.
    delete sourceManifest.sourceSignature;
    const oldSignature = JSON.parse(sourceManifest.buildSignature);
    oldSignature.searchIndexVersion = CODE_INDEX_VERSION - 1;
    sourceManifest.buildSignature = JSON.stringify(oldSignature);
    fs.writeFileSync(manifestPath, JSON.stringify(sourceManifest));
    const migration = run(engine, false);
    assert.equal(migration.status, 0, migration.stderr || migration.stdout);
    assert.equal(
      fs.readFileSync(gitLog, 'utf8'),
      gitCalls,
      'index upgrades never redownload pinned sources'
    );
    assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).repoCount, 1);
    const shared = run(engine, false, true);
    assert.equal(shared.status, 0, shared.stderr || shared.stdout);
    assert.equal(
      JSON.parse(fs.readFileSync(reportPath, 'utf8')).repoCount,
      0,
      'work and batch share the same current check'
    );
    const check = () =>
      spawnSync(process.execPath, ['--import', 'tsx', path.resolve('scripts/corpus-state.ts')], {
        cwd: root,
        encoding: 'utf8',
        env: { ...process.env, TSX_TSCONFIG_PATH: path.resolve('tsconfig.json') },
      });
    const valid = check();
    assert.equal(valid.status, 0, valid.stdout + valid.stderr);
    const db = new Database(path.join(directory, 'code-index.sqlite'));
    db.prepare('UPDATE Metadata SET Version = ?').run(CODE_INDEX_VERSION - 1);
    db.close();
    assert.equal(check().status, 1, 'corpus:check rejects stale SQLite metadata');
    const rebuild = run(engine, false, true);
    assert.equal(rebuild.status, 0, rebuild.stderr || rebuild.stdout);
    assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).repoCount, 1);
    assert.equal(fs.readFileSync(gitLog, 'utf8'), gitCalls);
    assert.equal(check().status, 0);

    const failingEngine = path.join(root, 'failing-engine');
    fs.writeFileSync(
      failingEngine,
      `#!${process.execPath}\nconsole.error('fixture engine failure'); process.exit(2);\n`
    );
    fs.chmodSync(failingEngine, 0o755);
    const failure = run(failingEngine);
    assert.equal(failure.status, 1, failure.stderr || failure.stdout);
    assert.match(
      failure.stdout,
      /Native index failed: [\s\S]*fixture engine failure[\s\S]*Clean up temporary index files/
    );
    const failed = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    assert.equal(failed.failures[0].phase, 'index');
    assert.equal(failed.repoCount, 0);
    assert.deepEqual(
      fs
        .readdirSync(path.join(root, 'repos', config.owner, config.repo, config.revision))
        .filter((name) => name.startsWith('.index-')),
      []
    );
    assert.equal(fs.readFileSync(gitLog, 'utf8'), gitCalls);
    assert.ok(
      fs.existsSync(
        path.join(root, 'repos', config.owner, config.repo, config.revision, 'code-index.sqlite')
      )
    );
    const retry = run();
    assert.equal(retry.status, 0, retry.stderr || retry.stdout);
    assert.equal(fs.readFileSync(gitLog, 'utf8'), gitCalls);
    assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).repoCount, 1);
  }
);
