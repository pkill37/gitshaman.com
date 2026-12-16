import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { CODE_INDEX_VERSION } from '../src/lib/code-index';
import { getCorpusBuildSignature } from '../scripts/corpus-manifest';
import { CURATED_REPOS, type CuratedRepoConfig } from '../src/lib/curated-repos';

async function writeCorpusFixture(directory: string, repo: CuratedRepoConfig): Promise<number> {
  const tree = [{ name: 'fixture.c', type: 'f' as const }];
  const signature = getCorpusBuildSignature(repo, tree);
  await fs.mkdir(path.join(directory, 'engine'), { recursive: true });
  await fs.writeFile(
    path.join(directory, 'repo-manifest.json'),
    JSON.stringify({ tree, buildSignature: signature })
  );
  await fs.writeFile(
    path.join(directory, 'engine/manifest.json'),
    JSON.stringify({ version: 2, extractor: 'tree-sitter-v2.1', entities: {}, signature })
  );
  const db = new Database(path.join(directory, 'code-index.sqlite'));
  db.exec(
    'CREATE TABLE Metadata(Version INTEGER, BuildSignature TEXT, Branch TEXT, FileCount INTEGER)'
  );
  db.prepare('INSERT INTO Metadata VALUES (?, ?, ?, ?)').run(
    CODE_INDEX_VERSION,
    signature,
    repo.revision,
    0
  );
  db.close();
  const sizes = await Promise.all(
    ['repo-manifest.json', 'engine/manifest.json', 'code-index.sqlite'].map(
      async (file) => (await fs.stat(path.join(directory, file))).size
    )
  );
  return sizes.reduce((sum, size) => sum + size, 0);
}

test('successive deployment batches retain earlier repositories without local copies', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-batches-'));
  try {
    const repos = CURATED_REPOS.filter((repo) => !repo.androidWorkspace).slice(0, 2);
    const bin = path.join(root, 'bin');
    const remote = path.join(root, 'remote');
    await fs.mkdir(bin);
    await fs.copyFile(
      new URL('./fixtures/fake-r2-cli.mjs', import.meta.url),
      path.join(bin, 'aws')
    );
    await fs.chmod(path.join(bin, 'aws'), 0o755);
    const manifestKey = 'deployments/curated-corpus.json';
    const sizes = new Map<number, number>();
    async function batch(index: number) {
      const repo = repos[index];
      const local = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
      await fs.mkdir(local, { recursive: true });
      sizes.set(index, await writeCorpusFixture(local, repo));
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
          fileURLToPath(new URL('../scripts/deploy-r2.ts', import.meta.url)),
          ...(index === 0
            ? [`--only=${repo.owner}/${repo.repo}`]
            : ['--only', `${repo.owner}/${repo.repo}`]),
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 30_000,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            FAKE_R2_ROOT: remote,
            FAKE_R2_AUDIT: path.join(root, 'audit'),
            R2_BUCKET_NAME: 'test',
            CLOUDFLARE_ACCOUNT_ID: 'test',
            R2_ACCESS_KEY_ID: 'test',
            R2_SECRET_ACCESS_KEY: 'test',
          },
        }
      );
      assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
      await fs.rm(local, { recursive: true });
      return JSON.parse(await fs.readFile(path.join(remote, manifestKey), 'utf8'));
    }
    await batch(0);
    const manifest = await batch(1);
    assert.deepEqual(
      manifest.repositories.map((repo: { id: string }) => repo.id).sort(),
      repos.map((repo) => repo.id).sort()
    );
    assert.equal(manifest.artifactCounts.corpusFiles, 6);
    await assert.rejects(fs.access(path.join(remote, 'sitemaps')));
    assert.equal(
      manifest.artifactCounts.corpusBytes,
      [...sizes.values()].reduce((sum, size) => sum + size, 0)
    );
    const repeated = await batch(0);
    assert.deepEqual(repeated, manifest);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('partial deployment refuses a missing existing inventory before uploading', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-missing-inventory-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const [existing, selected] = CURATED_REPOS.filter((repo) => !repo.androidWorkspace).slice(0, 2);
  const remote = path.join(root, 'remote');
  const bin = path.join(root, 'bin');
  const audit = path.join(root, 'audit');
  await fs.mkdir(bin);
  await fs.copyFile(new URL('./fixtures/fake-r2-cli.mjs', import.meta.url), path.join(bin, 'aws'));
  await fs.chmod(path.join(bin, 'aws'), 0o755);
  await writeCorpusFixture(
    path.join(root, 'repos', selected.owner, selected.repo, selected.revision),
    selected
  );
  const manifestPath = path.join(remote, 'deployments/curated-corpus.json');
  await fs.mkdir(path.dirname(manifestPath), { recursive: true });
  const previous = JSON.stringify({
    schemaVersion: 1,
    repositories: [
      {
        id: existing.id,
        owner: existing.owner,
        repo: existing.repo,
        revision: existing.revision,
        buildSignature: 'old',
      },
    ],
  });
  await fs.writeFile(manifestPath, previous);
  await fs.writeFile(audit, '');
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
      fileURLToPath(new URL('../scripts/deploy-r2.ts', import.meta.url)),
      `--only=${selected.owner}/${selected.repo}`,
    ],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 30_000,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        FAKE_R2_ROOT: remote,
        FAKE_R2_AUDIT: audit,
        R2_BUCKET_NAME: 'test',
        CLOUDFLARE_ACCOUNT_ID: 'test',
        R2_ACCESS_KEY_ID: 'test',
        R2_SECRET_ACCESS_KEY: 'test',
      },
    }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Missing or empty inventory/);
  assert.equal(await fs.readFile(audit, 'utf8'), '');
  assert.equal(await fs.readFile(manifestPath, 'utf8'), previous);
});

test('deployment rejects a manifest-only Android corpus before contacting R2', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-android-preflight-'));
  try {
    const repo = CURATED_REPOS.find((entry) => entry.owner === 'LineageOS')!;
    const local = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
    await fs.mkdir(local, { recursive: true });
    await fs.writeFile(path.join(local, 'repo-manifest.json'), JSON.stringify({ tree: [] }));
    await fs.writeFile(path.join(local, 'code-index.sqlite'), 'index');
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
         import { CURATED_REPOS } from ${JSON.stringify(new URL('../src/lib/curated-repos.ts', import.meta.url).href)};
         import { runAwsSync } from ${JSON.stringify(new URL('../scripts/deploy-r2.ts', import.meta.url).href)};
         await assert.rejects(runAwsSync(
           { bucketName: 'test', accountId: 'test', accessKeyId: 'test', secretAccessKey: 'test' },
           { repositories: CURATED_REPOS.filter(repo => repo.owner === 'LineageOS') }
         ), /Cannot deploy incomplete Android workspace/);`,
      ],
      { cwd: root, encoding: 'utf8', timeout: 30_000 }
    );
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const failure of ['unfinished', 'old-schema', 'missing-pack']) {
  test(`deployment rejects ${failure} indexes before contacting R2`, async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-stale-'));
    t.after(() => fs.rm(root, { recursive: true, force: true }));
    const repo = CURATED_REPOS.find((entry) => !entry.androidWorkspace)!;
    const local = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
    await writeCorpusFixture(local, repo);
    if (failure === 'unfinished') {
      await fs.writeFile(
        path.join(local, 'repo-index-status.json'),
        JSON.stringify({ status: 'running' })
      );
    } else if (failure === 'old-schema') {
      const db = new Database(path.join(local, 'code-index.sqlite'));
      db.prepare('UPDATE Metadata SET Version = ?').run(CODE_INDEX_VERSION - 1);
      db.close();
    } else {
      const manifestPath = path.join(local, 'engine/manifest.json');
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      manifest.version = 3;
      manifest.packs = { ab: { data: 'a'.repeat(64), index: { hash: 'b'.repeat(64), size: 2 } } };
      await fs.writeFile(manifestPath, JSON.stringify(manifest));
    }
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
        '--input-type=module',
        '-e',
        `import assert from 'node:assert/strict';
       import { runAwsSync } from ${JSON.stringify(new URL('../scripts/deploy-r2.ts', import.meta.url).href)};
       await assert.rejects(runAwsSync(
         { bucketName: 'test', accountId: 'test', accessKeyId: 'test', secretAccessKey: 'test' },
         { repositories: [${JSON.stringify(repo)}] }
       ), /Cannot deploy stale or incomplete corpus/);`,
      ],
      { cwd: root, encoding: 'utf8', env: { ...process.env, PATH: '' } }
    );
    assert.equal(result.status, 0, result.stderr);
  });
}

test('deployment uploads only the diff and repairs deletions on an unchanged deployment', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'deploy-integration-'));
  try {
    const repo = CURATED_REPOS[0];
    const prefix = `repos/${repo.owner}/${repo.repo}/${repo.revision}`;
    const inventoryKey = `deployments/inventory/${repo.owner}/${repo.repo}/${repo.revision}.json`;
    const manifestKey = 'deployments/curated-corpus.json';
    const local = path.join(root, prefix);
    const remote = path.join(root, 'remote');
    const audit = path.join(root, 'uploads');
    const bin = path.join(root, 'bin');
    await fs.mkdir(local, { recursive: true });
    await fs.mkdir(bin);
    await fs.copyFile(
      new URL('./fixtures/fake-r2-cli.mjs', import.meta.url),
      path.join(bin, 'aws')
    );
    await fs.chmod(path.join(bin, 'aws'), 0o755);
    await writeCorpusFixture(local, repo);
    await fs.mkdir(path.join(local, 'engine/code-map'));
    await fs.writeFile(path.join(local, 'engine/code-map/manifest.json'), 'obsolete');
    await fs.writeFile(path.join(local, 'source.c'), 'aaaa');
    const program = `
      import { CURATED_REPOS } from ${JSON.stringify(new URL('../src/lib/curated-repos.ts', import.meta.url).href)};
      import { runAwsSync } from ${JSON.stringify(new URL('../scripts/deploy-r2.ts', import.meta.url).href)};
      CURATED_REPOS.splice(1);
      await runAwsSync({ bucketName: 'test', accountId: 'test', accessKeyId: 'test', secretAccessKey: 'test' });
    `;
    async function deploy() {
      await fs.writeFile(audit, '');
      const result = spawnSync(
        process.execPath,
        [
          '--import',
          fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
          '--input-type=module',
          '-e',
          program,
        ],
        {
          cwd: root,
          encoding: 'utf8',
          timeout: 90_000,
          env: {
            ...process.env,
            PATH: `${bin}${path.delimiter}${process.env.PATH}`,
            FAKE_R2_ROOT: remote,
            FAKE_R2_AUDIT: audit,
          },
        }
      );
      assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
      return (await fs.readFile(audit, 'utf8')).trim().split('\n').filter(Boolean).sort();
    }
    assert.deepEqual(
      await deploy(),
      [
        'code-index.sqlite',
        'repo-manifest.json',
        'source.c',
        `${prefix}/engine/manifest.json`,
        inventoryKey,
        manifestKey,
      ].sort()
    );
    await assert.rejects(fs.access(path.join(remote, prefix, 'engine/code-map')));
    assert.deepEqual(await deploy(), []);
    await fs.writeFile(path.join(local, 'source.c'), 'bbbb');
    assert.deepEqual(await deploy(), [inventoryKey, 'source.c'].sort());
    assert.equal(await fs.readFile(path.join(remote, prefix, 'source.c'), 'utf8'), 'bbbb');
    await fs.unlink(path.join(remote, prefix, 'code-index.sqlite'));
    assert.deepEqual(await deploy(), ['code-index.sqlite']);
    assert.deepEqual(await deploy(), []);
    await fs.unlink(path.join(remote, manifestKey));
    assert.deepEqual(await deploy(), [manifestKey]);
    await fs.unlink(path.join(remote, inventoryKey));
    assert.deepEqual(await deploy(), [inventoryKey]);
    assert.deepEqual(await deploy(), []);
    await fs.writeFile(path.join(remote, prefix, 'source.c'), 'cccc');
    assert.deepEqual(await deploy(), ['source.c']);
    await fs.writeFile(path.join(local, 'new.c'), 'new');
    assert.deepEqual(await deploy(), [inventoryKey, manifestKey, 'new.c'].sort());
    assert.deepEqual(await deploy(), []);
    // Native manifests publish after blocks; Android's workspace publishes after project manifests.
    const block = 'engine/blocks/fixture';
    const engine = 'engine/manifest.json';
    const project = 'android/snapshots/s/projects/p/engine/manifest.json';
    const workspace = 'android/workspace.json';
    const originalEngine = JSON.parse(await fs.readFile(path.join(local, engine), 'utf8'));
    for (const [key, value] of [
      [block, 'immutable'],
      [engine, JSON.stringify({ ...originalEngine, publicationOrderFixture: true })],
      [project, '{"version":2}'],
      [workspace, '{"snapshot":"s"}'],
    ]) {
      await fs.mkdir(path.dirname(path.join(local, key)), { recursive: true });
      await fs.writeFile(path.join(local, key), value);
    }
    await deploy();
    const sequence = (await fs.readFile(audit, 'utf8')).trim().split('\n');
    assert.ok(sequence.indexOf(block) < sequence.indexOf(`${prefix}/${engine}`));
    assert.ok(sequence.indexOf(`${prefix}/${engine}`) < sequence.indexOf(`${prefix}/${workspace}`));
    assert.ok(
      sequence.indexOf(`${prefix}/${project}`) < sequence.indexOf(`${prefix}/${workspace}`)
    );
    assert.deepEqual(await deploy(), []);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
