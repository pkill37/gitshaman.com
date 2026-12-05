import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { test } from 'node:test';
import { buildAndroidWorkspace } from '../scripts/android-workspace';
import { checkAndroidWorkspace } from '../scripts/corpus-state';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import { repoPythonEnv } from '../scripts/android-repo-tool';

const repoTool = process.env.REPO_TEST_TOOL;

test(
  'real repo sync resolves includes, all groups, mappings and locked commits',
  {
    skip:
      !repoTool &&
      'Set REPO_TEST_TOOL to the launcher in an official git-repo source checkout to run the local fixture',
    timeout: 120_000,
  },
  async () => {
    const root = fs.realpathSync(
      fs.mkdtempSync(
        path.join(process.env.REPO_TEST_ROOT ?? os.tmpdir(), 'android-repo-integration-')
      )
    );
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: 'pipe',
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
      }).trim();
    const createRepository = (directory: string, files: Record<string, string>) => {
      fs.mkdirSync(directory, { recursive: true });
      git(directory, 'init', '--quiet', '-b', 'main');
      for (const [file, contents] of Object.entries(files))
        fs.writeFileSync(path.join(directory, file), contents);
      git(directory, 'add', '.');
      git(
        directory,
        '-c',
        'user.name=Repo Test',
        '-c',
        'user.email=repo@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'fixture'
      );
      return git(directory, 'rev-parse', 'HEAD');
    };
    try {
      // Bootstrap offline from a complete, unsigned snapshot of the real tool.
      const toolSource = path.dirname(path.resolve(repoTool!));
      assert.ok(
        fs.existsSync(path.join(toolSource, 'main.py')),
        'REPO_TEST_TOOL must point to the launcher in a complete git-repo source checkout'
      );
      const localTool = path.join(root, 'repo-tool');
      fs.cpSync(toolSource, localTool, {
        recursive: true,
        filter: (source) =>
          !['.git', '__pycache__'].includes(path.basename(source)) &&
          !path.basename(source).startsWith('._'),
      });
      // Reproduce macOS sidecars even on filesystems that do not create them.
      fs.writeFileSync(path.join(localTool, 'subcmds', '._fixture.py'), Buffer.from([0, 1, 2]));
      git(localTool, 'init', '--quiet', '-b', 'stable');
      git(localTool, 'add', '.');
      git(
        localTool,
        '-c',
        'user.name=Repo Test',
        '-c',
        'user.email=repo@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'official repo fixture'
      );
      const remotes = path.join(root, 'remotes');
      const oldBaseCommit = createRepository(path.join(remotes, 'base'), {
        'main.ts': 'export const old = 0;\n',
      });
      git(path.join(remotes, 'base'), 'tag', 'old-release');
      git(path.join(remotes, 'base'), 'branch', 'unrelated');
      fs.writeFileSync(path.join(remotes, 'base', 'main.ts'), 'export const original = 1;\n');
      git(path.join(remotes, 'base'), 'add', '.');
      git(
        path.join(remotes, 'base'),
        '-c',
        'user.name=Repo Test',
        '-c',
        'user.email=repo@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'latest release'
      );
      const baseCommit = git(path.join(remotes, 'base'), 'rev-parse', 'HEAD');
      git(path.join(remotes, 'base'), 'tag', 'current-release');
      createRepository(path.join(remotes, 'core'), { 'core.ts': 'export const core = 1;\n' });
      const manifest = `<manifest><remote name="local" fetch="file://${remotes}/"/><default remote="local" revision="refs/heads/main"/><project name="base" path="frameworks/base" revision="refs/tags/current-release"><copyfile src="main.ts" dest="root.ts"/></project><include name="extra.xml"/></manifest>`;
      const manifestCommit = createRepository(path.join(remotes, 'manifest'), {
        'default.xml': manifest,
        'extra.xml':
          '<manifest><project name="core" path="system/core" groups="notdefault"/><project name="missing-unselected" path="tools/unselected"/><project name="missing-external" path="external/demo"/><project name="missing-external-root" path="external"/><project name="missing-prebuilts" path="prebuilts/clang"/><project name="missing-prebuilts-root" path="prebuilts"/><project name="missing-kernel-prebuilts" path="kernel/prebuilts/6.18/arm64"/><project name="missing-kernel-prebuilts-root" path="kernel/prebuilts"/></manifest>',
        'README.md': 'Commanding manifest documentation',
      });
      const config = {
        ...CURATED_REPOS.find((entry) => entry.androidWorkspace)!,
        id: 'real-repo-fixture',
        owner: 'fixture',
        repo: 'manifest',
        revision: manifestCommit,
        androidWorkspace: {
          manifestUrl: `file://${path.join(remotes, 'manifest')}`,
          projects: ['frameworks/base', 'system/core'],
        },
      };
      const commands: string[][] = [];
      const runRepo = async (args: string[], cwd: string) => {
        commands.push(args);
        if (args[0] === 'sync') {
          const localManifests = path.join(cwd, '.repo', 'local_manifests');
          fs.mkdirSync(localManifests, { recursive: true });
          fs.writeFileSync(
            path.join(localManifests, '._gitshaman-lock.xml'),
            Buffer.from([0, 1, 2])
          );
        }
        let output = '';
        await new Promise<void>((resolve, reject) => {
          // The local test copy of repo is unsigned; production keeps normal verification.
          const child = spawn(
            'python3',
            [
              path.join(localTool, 'repo'),
              ...args,
              ...(args[0] === 'init' ? ['--no-repo-verify'] : []),
            ],
            {
              cwd,
              env: repoPythonEnv({
                ...process.env,
                GIT_ALLOW_PROTOCOL: 'file',
                GIT_CONFIG_COUNT: '2',
                GIT_CONFIG_KEY_0: 'user.name',
                GIT_CONFIG_VALUE_0: 'Repo Test',
                GIT_CONFIG_KEY_1: 'user.email',
                GIT_CONFIG_VALUE_1: 'repo@example.invalid',
              }),
              stdio: ['ignore', 'pipe', 'pipe'],
            }
          );
          child.stdout.on('data', (data: Buffer) => {
            output += data.toString();
          });
          child.stderr.on('data', (data: Buffer) => {
            output += data.toString();
          });
          child.once('error', reject);
          child.once('close', (code) => (code === 0 ? resolve() : reject(new Error(output))));
        });
        if (args[0] === 'sync') {
          assert.match(
            output,
            /From file:\/\//,
            'successful fetches remain visible with piped stdio'
          );
          assert.ok(
            !fs.existsSync(path.join(cwd, 'external')),
            'external projects are not checked out'
          );
          assert.ok(
            !fs.existsSync(path.join(cwd, '.repo', 'project-objects', 'missing-external.git')),
            'external project objects are not downloaded'
          );
          assert.ok(
            !fs.existsSync(path.join(cwd, 'tools/unselected')),
            'unselected projects are not checked out'
          );
          assert.ok(
            !fs.existsSync(path.join(cwd, '.repo/project-objects/missing-unselected.git')),
            'unselected Git objects are not downloaded'
          );
          assert.ok(!fs.existsSync(path.join(cwd, 'prebuilts')), 'prebuilts are not checked out');
          assert.ok(
            !fs.existsSync(path.join(cwd, '.repo', 'project-objects', 'missing-prebuilts.git')),
            'prebuilts Git objects are not downloaded'
          );
          assert.ok(!fs.existsSync(path.join(cwd, 'kernel/prebuilts')));
          assert.ok(
            !fs.existsSync(
              path.join(cwd, '.repo', 'project-objects', 'missing-kernel-prebuilts.git')
            ),
            'kernel prebuilts Git objects are not downloaded'
          );
          const base = path.join(cwd, 'frameworks/base');
          assert.equal(
            git(base, 'rev-list', '--all', '--count'),
            '1',
            'only one commit is retained'
          );
          assert.ok(!git(base, 'for-each-ref', '--format=%(refname)').includes('old-release'));
          assert.ok(!git(base, 'for-each-ref', '--format=%(refname)').includes('unrelated'));
          assert.throws(
            () => git(base, 'cat-file', '-e', `${oldBaseCommit}^{commit}`),
            'older history was not downloaded'
          );
          assert.ok(
            fs.existsSync(path.join(cwd, 'system/core/core.ts')),
            'repo fetched the notdefault project from the included manifest'
          );
          assert.equal(
            fs.readFileSync(path.join(cwd, 'root.ts'), 'utf8'),
            'export const original = 1;\n',
            'repo applied copyfile'
          );
          assert.ok(
            !fs.existsSync(path.join(cwd, '..', 'snapshot/projects')),
            'indexing starts after sync'
          );
        }
      };
      const corpusRoot = path.join(root, 'repos');
      const lockRoot = path.join(root, 'locks');
      fs.mkdirSync(lockRoot);
      fs.writeFileSync(
        path.join(lockRoot, `${config.id}.json`),
        JSON.stringify({
          version: 1,
          owner: config.owner,
          repo: config.repo,
          manifestCommit: config.revision,
          projects: ['external/demo', 'prebuilts/clang', 'kernel/prebuilts/6.18/arm64'].map(
            (mount, index) => ({
              path: mount,
              name: ['missing-external', 'missing-prebuilts', 'missing-kernel-prebuilts'][index],
              url: `file://${remotes}/${['missing-external', 'missing-prebuilts', 'missing-kernel-prebuilts'][index]}`,
              revision: 'refs/heads/main',
              commit: 'a'.repeat(40),
              mappings: [],
            })
          ),
        })
      );
      const workspace = await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
      assert.ok(
        !JSON.parse(
          fs.readFileSync(path.join(lockRoot, `${config.id}.json`), 'utf8')
        ).projects.some((project: { path: string }) =>
          /^(external|prebuilts|kernel\/prebuilts)(\/|$)/.test(project.path)
        )
      );
      const androidRoot = path.join(
        corpusRoot,
        config.owner,
        config.repo,
        config.revision,
        'android'
      );
      assert.ok(!fs.readdirSync(androidRoot).some((entry) => entry.startsWith('.work-')));
      assert.equal(workspace.projects.length, 2);
      assert.equal(
        workspace.projects.find((project) => project.path === 'frameworks/base')!.commit,
        baseCommit
      );
      assert.equal((await checkAndroidWorkspace(config, corpusRoot)).snapshot, workspace.snapshot);
      assert.deepEqual(
        commands.map((args) => args[0]),
        ['init', 'manifest', 'manifest', 'sync', 'manifest']
      );
      // Move the branch forward; a rebuilt snapshot must still use the recorded pin.
      fs.writeFileSync(path.join(remotes, 'base', 'main.ts'), 'export const changed = 2;\n');
      git(path.join(remotes, 'base'), 'add', '.');
      git(
        path.join(remotes, 'base'),
        '-c',
        'user.name=Repo Test',
        '-c',
        'user.email=repo@example.invalid',
        'commit',
        '--quiet',
        '-m',
        'advance branch'
      );
      fs.unlinkSync(
        path.join(corpusRoot, config.owner, config.repo, config.revision, 'android/workspace.json')
      );
      const rebuilt = await buildAndroidWorkspace(config, { corpusRoot, lockRoot, runRepo });
      assert.equal(rebuilt.snapshot, workspace.snapshot);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
);
