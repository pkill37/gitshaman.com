import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { inspectRepoCorpusState, checkAndroidWorkspace } from '../scripts/corpus-state';
import { CODE_INDEX_VERSION, type LoadedCodeIndex } from '../src/lib/code-index';
import path from 'node:path';
import Database from 'better-sqlite3';
import { parseRepoManifest } from '../scripts/android-manifest';
import { androidRepoFixture, repoManifestFixture } from './helpers/android-repo';
import { syncAndroidRepo } from '../scripts/android-repo';

import { buildAndroidWorkspace } from '../scripts/android-workspace';
import {
  androidSourceTree,
  resolveAndroidAlias,
  androidUpstreamUrl,
  safeAndroidPath,
} from '../src/lib/android/workspace';
import { AndroidWorkspaceSource, getAndroidWorkspaceSource } from '../src/lib/android/source';
import { fetchRepositoryFile } from '../src/lib/github-api';
import { CURATED_REPOS, type CuratedRepoConfig } from '../src/lib/curated-repos';

const sha = 'a'.repeat(40);
const manifest = `<manifest><remote name="github" fetch=".."/><default remote="github" revision="refs/heads/release"/><project path="frameworks/base" name="example/base"><linkfile src="main.ts" dest="main.ts"/></project><include name="extra.xml"/></manifest>`;
const extra = `<manifest><project path="system/core" name="example/core" revision="v1"/></manifest>`;
const projects = [
  {
    path: 'frameworks/base',
    name: 'example/base',
    url: 'https://source.example/example/base',
    revision: 'refs/heads/release',
    commit: sha,
    mappings: [{ kind: 'linkfile' as const, src: 'main.ts', dest: 'main.ts' }],
  },
  {
    path: 'system/core',
    name: 'example/core',
    url: 'https://source.example/example/core',
    revision: 'v1',
    commit: sha,
    mappings: [],
  },
];

test('missing Android snapshots explain platform failures and retry after publication', async (t) => {
  const config = CURATED_REPOS.find((entry) => entry.owner === 'LineageOS')!;
  const requests: string[] = [];
  let published = false;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : input.toString();
    requests.push(url);
    assert.ok(url.endsWith('/android/workspace.json'));
    return published
      ? Response.json({
          version: 1,
          owner: config.owner,
          repo: config.repo,
          manifestCommit: config.revision,
          snapshot: 'a'.repeat(64),
          projects: [],
          aliases: [],
          manifestTree: [],
        })
      : new Response(null, { status: 404 });
  });
  await assert.rejects(
    fetchRepositoryFile(
      config.owner,
      config.repo,
      config.revision,
      'system/core/init/selinux.cpp',
      {
        sourceMode: 'r2-bucket',
      }
    ),
    /Android source snapshot is unavailable.*platform sources have not been published/
  );
  assert.equal(requests.length, 1, 'does not request platform source from the manifest repo');
  published = true;
  assert.ok(
    await getAndroidWorkspaceSource(config.owner, config.repo, config.revision, 'r2-bucket')
  );
  assert.equal(requests.length, 2, 'a missing pointer is not cached for the rest of the session');
});

test('repo sync fetches only configured core projects and retains their locked commits', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'android-core-selection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const config = {
    ...CURATED_REPOS.find((entry) => entry.androidWorkspace)!,
    androidWorkspace: { projects: ['frameworks/base'] },
  };
  const checkout = path.join(root, 'checkout');
  const result = await syncAndroidRepo(
    config,
    checkout,
    root,
    {
      version: 1,
      owner: config.owner,
      repo: config.repo,
      manifestCommit: config.revision,
      projects,
    },
    androidRepoFixture({
      projects,
      sync: async () => {
        const exclusions = fs.readFileSync(
          path.join(checkout, '.repo/local_manifests/gitshaman-exclude.xml'),
          'utf8'
        );
        assert.match(exclusions, /path="system\/core"/);
        assert.doesNotMatch(exclusions, /path="frameworks\/base"/);
        const pins = fs.readFileSync(
          path.join(checkout, '.repo/local_manifests/gitshaman-lock.xml'),
          'utf8'
        );
        assert.match(pins, /path="frameworks\/base"/);
        assert.doesNotMatch(pins, /path="system\/core"/);
      },
    })
  );
  assert.deepEqual(result, [projects[0]]);
});

test('repo manifest exports supply project metadata and pinned revisions', () => {
  const resolved = parseRepoManifest(
    repoManifestFixture(projects),
    'https://source.example/manifest'
  );
  assert.deepEqual(
    resolved,
    projects.map(({ commit: _commit, ...project }) => project)
  );
  assert.ok(
    parseRepoManifest(repoManifestFixture(projects, true), 'https://source.example/manifest').every(
      (project) => project.revision === sha
    )
  );
});

test('raw manifest resolution belongs to repo, and exported paths must be safe', () => {
  assert.throws(
    () => parseRepoManifest(manifest, 'https://source.example/manifest'),
    /resolved export/
  );
  assert.throws(
    () => parseRepoManifest('<!DOCTYPE manifest><manifest/>', 'https://source.example'),
    /Invalid/
  );
  for (const value of ['../escape', '/root', 'a/../b', 'a\\b', 'a//b'])
    for (const options of [{}, { file: true }])
      assert.throws(() => safeAndroidPath(value, options));
  for (const value of ['test?.properties', 'test#.properties', 'test:.properties']) {
    assert.throws(() => safeAndroidPath(value));
    assert.equal(safeAndroidPath(value, { file: true }), value);
  }
  assert.throws(
    () =>
      parseRepoManifest(repoManifestFixture([projects[0], projects[0]]), 'https://source.example'),
    /Duplicate/
  );
});

test('Android source file URLs encode reserved characters in repository filenames', async (t) => {
  const config = CURATED_REPOS.find((entry) => entry.androidWorkspace)!;
  const source = new AndroidWorkspaceSource(
    {
      version: 1,
      owner: config.owner,
      repo: config.repo,
      manifestCommit: config.revision,
      snapshot: 'a'.repeat(64),
      projects: [],
      aliases: [],
      manifestTree: [],
    },
    'https://source.example/android'
  );
  const requests: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    requests.push(url);
    return new Response('reserved filename content');
  });
  for (const file of ['test?.properties', 'test#.properties', 'test:.properties']) {
    assert.equal((await source.file(file)).content, 'reserved filename content');
    assert.equal(
      requests.at(-1),
      `https://source.example/android/snapshots/${'a'.repeat(64)}/manifest/${encodeURIComponent(file)}`
    );
  }
});

test('workspace snapshots pin revisions, merge paths, bound index lifetime and preserve publication on failure', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-android-test-'));
  try {
    const config: CuratedRepoConfig = {
      ...CURATED_REPOS.find((entry) => entry.androidWorkspace)!,
      id: 'android-fixture',
      owner: 'example',
      repo: 'manifest',
      revision: sha,
      androidWorkspace: {
        projects: ['frameworks/base', 'system/core'],
        manifestUrl: 'https://source.example/manifest',
      },
    };
    const corpusRoot = path.join(temporary, 'repos'),
      lockRoot = path.join(temporary, 'locks');
    const root = path.join(corpusRoot, config.owner, config.repo, sha);
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'README.md'), 'Manifest documentation');
    fs.writeFileSync(path.join(root, 'default.xml'), manifest);
    fs.writeFileSync(path.join(root, 'extra.xml'), extra);
    // Simulate an existing core-only lock. The included project must still be
    // downloaded, and the original core commit must remain pinned.
    fs.mkdirSync(lockRoot, { recursive: true });
    const resolved = projects;
    fs.writeFileSync(
      path.join(lockRoot, `${config.id}.json`),
      JSON.stringify({
        version: 1,
        owner: config.owner,
        repo: config.repo,
        manifestCommit: sha,
        projects: [{ ...resolved[0], commit: sha }],
      })
    );
    const commands: string[] = [];
    const sourceInodes: number[] = [];
    let syncCalls = 0;
    const runRepo = androidRepoFixture({
      projects,
      manifestFiles: {
        'default.xml': manifest,
        'extra.xml': extra,
        'README.md': 'Manifest documentation',
      },
      events: commands,
      sync: async (cwd) => {
        syncCalls++;
        assert.ok(cwd.startsWith(path.join(root, 'android', '.work-')));
        assert.match(
          fs.readFileSync(path.join(cwd, '.repo', 'local_manifests', 'gitshaman-lock.xml'), 'utf8'),
          new RegExp(sha)
        );
        for (const project of projects) {
          const dest = path.join(cwd, project.path);
          fs.mkdirSync(dest, { recursive: true });
          fs.writeFileSync(
            path.join(dest, 'main.ts'),
            'export function sharedSymbol() { return 1; }\nsharedSymbol();\n'
          );
          fs.writeFileSync(
            path.join(dest, 'AndroidType.java'),
            '// class Commented {}\npublic final class AndroidType {}\n'
          );
          fs.symlinkSync('/etc/passwd', path.join(dest, 'escape'));
          fs.writeFileSync(path.join(dest, '.git'), 'gitdir: unused');
          fs.writeFileSync(path.join(dest, 'binary'), Buffer.from([1, 0, 2]));
          fs.writeFileSync(path.join(dest, 'large'), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
          sourceInodes.push(fs.statSync(path.join(dest, 'main.ts')).ino);
        }
        assert.ok(
          !fs.existsSync(path.join(cwd, '..', 'snapshot', 'projects')),
          'indexing waits for repo sync'
        );
      },
    });
    const workspace = await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
    assert.ok(workspace.manifestTree.some((entry) => entry.name === 'README.md'));
    assert.equal(workspace.projects.length, 2);
    assert.equal(syncCalls, 1);
    assert.deepEqual(
      commands.map((command) => command.split(' ')[0]),
      ['init', 'manifest', 'sync', 'manifest']
    );
    assert.match(commands[0], /--groups=all/);
    assert.match(commands[0], /--platform=all/);
    assert.match(commands[0], /--depth=1/);
    assert.match(commands[0], /--manifest-depth=1/);
    assert.match(commands[0], /--no-tags/);
    assert.match(commands[2], /--no-manifest-update/);
    assert.match(commands[2], /--detach/);
    assert.match(commands[2], /--prune/);
    assert.match(commands[2], /--no-tags/);
    assert.match(commands[3], /manifest -r/);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(lockRoot, `${config.id}.json`), 'utf8')).projects.length,
      2
    );
    assert.equal((await checkAndroidWorkspace(config, corpusRoot)).snapshot, workspace.snapshot);
    await assert.rejects(
      checkAndroidWorkspace(
        { ...config, androidWorkspace: { projects: ['frameworks/base'] } },
        corpusRoot
      ),
      /Incomplete Android coverage/
    );
    assert.deepEqual(
      androidSourceTree(workspace).map((node) => node.name),
      ['frameworks', 'system', 'main.ts']
    );
    assert.equal(resolveAndroidAlias(workspace, 'main.ts'), 'frameworks/base/main.ts');
    assert.equal(
      androidUpstreamUrl(workspace.projects[0], 'frameworks/base/main.ts', 2),
      `https://source.example/example/base/blob/${sha}/main.ts#L2`
    );
    const artifactRoot = path.join(root, 'android', 'snapshots', workspace.snapshot);
    for (const [index, project] of workspace.projects.entries()) {
      const source = path.join(artifactRoot, 'projects', project.id, 'tree', project.path);
      assert.equal(
        fs.statSync(path.join(source, 'main.ts')).ino,
        sourceInodes[index],
        'sources are published by rename without copying'
      );
      for (const excluded of ['.git', 'binary', 'large'])
        assert.ok(!fs.existsSync(path.join(source, excluded)));
    }
    const pointerPath = path.join(root, 'android', 'workspace.json');
    const fullPointer = fs.readFileSync(pointerPath, 'utf8');
    fs.writeFileSync(
      pointerPath,
      JSON.stringify({ ...workspace, projects: workspace.projects.slice(0, 1) })
    );
    await assert.rejects(checkAndroidWorkspace(config, corpusRoot), /Incomplete Android coverage/);
    fs.writeFileSync(pointerPath, fullPointer);
    let manifestFetches = 0;
    t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input.toString());
      const file = decodeURIComponent(url.pathname.split('/manifest/')[1] ?? '');
      assert.ok(file, 'search fetches manifest content from the pinned snapshot');
      manifestFetches++;
      return new Response(fs.readFileSync(path.join(artifactRoot, 'manifest', file), 'utf8'));
    });
    assert.ok(
      !fs.existsSync(
        path.join(artifactRoot, 'projects', 'frameworks__base', 'tree', 'frameworks/base/escape')
      )
    );
    let active = 0,
      maximum = 0;
    const source = new AndroidWorkspaceSource(
      workspace,
      'https://example.test',
      async (project) => {
        active++;
        maximum = Math.max(maximum, active);
        const db = new Database(
          path.join(artifactRoot, 'projects', project.id, 'code-index.sqlite'),
          { readonly: true }
        );
        const adapter = {
          prepare(sql: string) {
            const statement = db.prepare(sql);
            let rows: Record<string, unknown>[] = [],
              position = -1;
            return {
              bind(values: unknown[] = []) {
                rows = statement.bind(...values).all();
                position = -1;
              },
              step() {
                if (!rows.length && position === -1) {
                  try {
                    rows = statement.all();
                  } catch {
                    /* bound queries initialize in bind */
                  }
                }
                return ++position < rows.length;
              },
              getAsObject() {
                return rows[position];
              },
              free() {},
            };
          },
        };
        return {
          index: {
            db: adapter,
            version: 4,
            fileCount: project.fileCount,
            buildSignature: '',
          } satisfies LoadedCodeIndex,
          close() {
            db.close();
            active--;
          },
        };
      }
    );
    const [files, definitions, references] = await Promise.all([
      source.search('sharedSymbol'),
      source.definitions('sharedSymbol'),
      source.references('sharedSymbol'),
    ]);
    assert.equal(files.length, 2);
    assert.equal(definitions.length, 2);
    assert.equal(references.length, 4);
    assert.equal(maximum, 1);
    assert.equal(active, 0);
    assert.equal((await source.search('sharedSymbol', 'system/core')).length, 1);
    assert.deepEqual(
      (await source.search('default.xml')).map((entry) => entry.path),
      ['default.xml']
    );
    assert.deepEqual(
      (await source.search('Manifest documentation')).map((entry) => entry.path),
      ['README.md']
    );
    assert.deepEqual(await source.search('Manifest documentation', 'system/core'), []);
    assert.equal(manifestFetches, 3, 'manifest contents are reused across searches');
    const javaTypes = await source.definitions('AndroidType');
    assert.equal(javaTypes.length, 2);
    assert.equal(javaTypes[0].startLine, 2);
    assert.equal((await source.definitions('Commented')).length, 0);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(source.search('sharedSymbol', undefined, controller.signal));
    assert.equal((await source.search('sharedSymbol')).length, 2);
    await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
    assert.equal(syncCalls, 1, 'unchanged locks reuse the snapshot without invoking repo');
    const changedLock = JSON.parse(
      fs.readFileSync(path.join(lockRoot, `${config.id}.json`), 'utf8')
    );
    changedLock.projects[0].commit = 'b'.repeat(40);
    await assert.rejects(
      checkAndroidWorkspace(config, corpusRoot, { indexes: false, lock: changedLock }),
      /Android project locks changed/
    );
    const projectDirectory = path.join(
      root,
      'android',
      'snapshots',
      workspace.snapshot,
      'projects',
      workspace.projects[0].id
    );
    const projectDatabase = path.join(projectDirectory, 'code-index.sqlite');
    const inode = fs.statSync(projectDatabase).ino;
    await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo, reindex: true });
    assert.notEqual(fs.statSync(projectDatabase).ino, inode, 'reindex rebuilds component indexes');
    assert.equal(syncCalls, 1, 'reindex preserves pinned sources without a repo checkout');
    const db = new Database(projectDatabase);
    db.prepare('UPDATE Metadata SET Version = ?').run(CODE_INDEX_VERSION - 1);
    db.close();
    await assert.rejects(checkAndroidWorkspace(config, corpusRoot), /Stale SQLite index/);
    await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
    await checkAndroidWorkspace(config, corpusRoot);
    assert.equal(syncCalls, 1, 'stale indexes rebuild from retained source trees');
    const manifestPath = path.join(projectDirectory, 'engine', 'manifest.json');
    const engineManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    fs.rmSync(
      path.join(
        projectDirectory,
        'engine',
        'packs',
        (Object.values(engineManifest.packs)[0] as { data: string }).data
      )
    );
    await assert.rejects(checkAndroidWorkspace(config, corpusRoot), /Missing engine pack/);
    await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
    assert.equal(syncCalls, 1, 'missing packs never require downloading sources');
    // Exercise the same worker request used by the shared sync pipeline. No repo
    // runner is available in this child: it must reuse the existing source trees.
    const childLocks = path.join(temporary, 'src/curated/android-locks');
    fs.mkdirSync(childLocks, { recursive: true });
    fs.copyFileSync(
      path.join(lockRoot, `${config.id}.json`),
      path.join(childLocks, `${config.id}.json`)
    );
    const worker = spawnSync(
      process.execPath,
      [
        '--import',
        path.resolve('node_modules/tsx/dist/loader.mjs'),
        path.resolve('scripts/code-index-worker.ts'),
        root,
        path.join(temporary, 'worker-stats.json'),
        JSON.stringify({ config, reindex: true }),
      ],
      {
        cwd: temporary,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...process.env,
          TSX_TSCONFIG_PATH: path.resolve('tsconfig.json'),
          EXPLORAR_SKIP_SEMANTIC_ENRICHMENT: '1',
        },
      }
    );
    assert.equal(worker.status, 0, worker.stdout + worker.stderr);
    assert.doesNotMatch(worker.stdout, /repo init and repo sync/);
    const manifestIndex = new Database(path.join(root, 'code-index.sqlite'), { readonly: true });
    try {
      assert.equal(manifestIndex.prepare('SELECT FileCount FROM Metadata').get()?.FileCount, 3);
      assert.match(
        String(
          manifestIndex
            .prepare(
              "SELECT Content FROM FileSearch JOIN Files ON Files.Id = FileSearch.rowid WHERE Files.Path = 'README.md'"
            )
            .get()?.Content
        ),
        /Manifest documentation/
      );
    } finally {
      manifestIndex.close();
    }
    assert.deepEqual(await inspectRepoCorpusState(root, config), {
      sourceCurrent: true,
      indexCurrent: true,
    });

    const pointer = fs.readFileSync(path.join(root, 'android', 'workspace.json'), 'utf8');
    await assert.rejects(
      buildAndroidWorkspace(config, {
        corpusRoot,
        lockRoot,
        refresh: true,
        runRepo: androidRepoFixture({
          projects,
          sync: async (cwd) => {
            fs.mkdirSync(path.join(cwd, projects[0].path), { recursive: true });
            assert.ok(
              !fs.existsSync(path.join(cwd, '..', 'snapshot', 'projects')),
              'failed repo sync never starts indexing'
            );
            throw new Error('network failure');
          },
        }),
      }),
      /network failure/
    );
    assert.equal(fs.readFileSync(path.join(root, 'android', 'workspace.json'), 'utf8'), pointer);
    assert.ok(
      !fs.readdirSync(path.join(root, 'android')).some((name) => name.startsWith('.work-'))
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
});
