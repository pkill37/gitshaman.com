import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { CuratedRepoConfig } from '../src/lib/curated-repos';
import type { AndroidLockedProject, AndroidWorkspaceLock } from '../src/lib/android/workspace';
import { isAndroidExcludedProject } from '../src/lib/android/workspace';
import { parseRepoManifest } from './android-manifest';
import { ensureRepoLauncher, repoPythonEnv } from './android-repo-tool';

export type RepoCommandRunner = (args: string[], cwd: string) => Promise<void>;

// A starting floor, not an estimate of the complete Android checkout size.
const MIN_ANDROID_FREE_BYTES = 20 * 1024 ** 3;

export function assertAndroidDiskSpace(checkout: string): void {
  const { bavail, bsize } = fs.statfsSync(checkout);
  const available = bavail * bsize;
  if (available < MIN_ANDROID_FREE_BYTES)
    throw new Error(
      `Android checkout has only ${(available / 1024 ** 3).toFixed(1)} GiB available at ${checkout}. ` +
        'At least 20 GiB free is required to start; the full manifest may require substantially more. ' +
        'Free space on this volume or move the repository to a larger volume, then retry.'
    );
}

function runCommand(command: string, args: string[], cwd: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env: repoPythonEnv(),
      // Repo checks stderr.isatty() before drawing its dynamic progress UI.
      stdio: ['ignore', 'inherit', process.stderr.isTTY ? 'inherit' : 'pipe'],
    });
    let tail = '';
    let diskFull = false;
    child.stderr?.on('data', (data: Buffer) => {
      process.stderr.write(data);
      const output = tail + data.toString();
      diskFull ||= /no space left on device/i.test(output);
      tail = output.slice(-128);
    });
    child.once('error', reject);
    child.once('close', (code, signal) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              diskFull
                ? `Android repo ran out of disk space at ${cwd}. Free space on this volume or move the repository to a larger volume, then retry.`
                : `repo ${args[0]} failed (${signal ?? code})`
            )
          )
    );
  });
}

export function createRepoCommandRunner(
  launcher = ensureRepoLauncher,
  execute = runCommand,
  checkSpace = assertAndroidDiskSpace
): RepoCommandRunner {
  return async (args, cwd) => {
    if (args[0] === 'init' || args[0] === 'sync') checkSpace(cwd);
    try {
      await execute('repo', args, cwd);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const localLauncher = await launcher();
      try {
        await execute('python3', [localLauncher, ...args], cwd);
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT')
          throw new Error('Android repo requires python3 on PATH.', { cause });
        throw cause;
      }
    }
  };
}

const runRepoCommand = createRepoCommandRunner();

const xmlAttribute = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&apos;',
      })[char]!
  );

export async function syncAndroidRepo(
  config: CuratedRepoConfig,
  checkout: string,
  exports: string,
  lock: AndroidWorkspaceLock | undefined,
  runRepo = runRepoCommand
): Promise<AndroidLockedProject[]> {
  const url =
    config.androidWorkspace?.manifestUrl ?? `https://github.com/${config.owner}/${config.repo}`;
  fs.mkdirSync(checkout, { recursive: true });
  await runRepo(
    [
      'init',
      '-u',
      url,
      '-b',
      config.revision,
      '--depth=1',
      '--manifest-depth=1',
      '--current-branch',
      '--no-tags',
      '--groups=all',
      '--platform=all',
      '--no-clone-bundle',
    ],
    checkout
  );
  const resolvedPath = path.join(exports, 'resolved-manifest.xml');
  await runRepo(['manifest', '-o', resolvedPath], checkout);
  let projects = parseRepoManifest(fs.readFileSync(resolvedPath, 'utf8'), url);
  for (const mount of config.androidWorkspace!.projects)
    if (!projects.some((project) => project.path === mount))
      throw new Error(`Required Android project is absent from manifest: ${mount}`);
  const baseline = config.androidWorkspace?.aospRevision;
  if (baseline) {
    const blueprint = projects.find((project) => project.path === 'build/blueprint');
    if (
      blueprint?.url !== 'https://android.googlesource.com/platform/build/blueprint' ||
      blueprint.revision !== baseline
    )
      throw new Error(`Android baseline mismatch for ${config.id}: expected ${baseline}`);
  }
  const selected = new Set(config.androidWorkspace!.projects);
  const excluded = projects.filter(
    (project) => !selected.has(project.path) || isAndroidExcludedProject(project.path)
  );
  const local = path.join(checkout, '.repo', 'local_manifests');
  if (excluded.length) {
    // Let repo remove these projects before any project objects are fetched.
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(
      path.join(local, 'gitshaman-exclude.xml'),
      `<manifest>${excluded
        .map(
          (project) =>
            `<remove-project name="${xmlAttribute(project.name)}" path="${xmlAttribute(project.path)}"/>`
        )
        .join('')}</manifest>\n`
    );
    console.log(
      `Android ${config.displayName}: excluding ${excluded.length} projects outside the configured core source snapshot before sync`
    );
    await runRepo(['manifest', '-o', resolvedPath], checkout);
    projects = parseRepoManifest(fs.readFileSync(resolvedPath, 'utf8'), url);
    if (
      projects.some(
        (project) => !selected.has(project.path) || isAndroidExcludedProject(project.path)
      )
    )
      throw new Error('Repo did not apply Android core project selection');
  }
  if (lock) {
    const retainedPins = lock.projects.filter((project) => selected.has(project.path));
    for (const locked of retainedPins) {
      const project = projects.find((entry) => entry.path === locked.path);
      if (
        !project ||
        project.name !== locked.name ||
        project.url !== locked.url ||
        project.revision !== locked.revision ||
        JSON.stringify(project.mappings) !== JSON.stringify(locked.mappings)
      )
        throw new Error('Android manifest selection differs from lockfile; use --refresh');
      if (!/^[a-f0-9]{40}$/.test(locked.commit))
        throw new Error(`Invalid Android lock: ${locked.path}`);
    }
    // Let repo apply previously recorded pins through its local-manifest mechanism.
    fs.mkdirSync(local, { recursive: true });
    fs.writeFileSync(
      path.join(local, 'gitshaman-lock.xml'),
      `<manifest>${retainedPins
        .map(
          (project) =>
            `<extend-project name="${xmlAttribute(project.name)}" path="${xmlAttribute(project.path)}" revision="${project.commit}"/>`
        )
        .join('')}</manifest>\n`
    );
  }
  // Repo owns project selection, includes, remotes, fetching, and copy/link operations.
  // Keep repo's default dynamic UI in terminals. With piped output, stream
  // fetch activity instead of buffering it behind repo's disabled TTY display.
  await runRepo(
    [
      'sync',
      ...(process.stderr.isTTY ? [] : ['--verbose', '--no-interleaved']),
      '--current-branch',
      '--detach',
      '--prune',
      '--optimized-fetch',
      '--no-manifest-update',
      '--no-clone-bundle',
      '--no-tags',
      '--fail-fast',
    ],
    checkout
  );
  const pinnedPath = path.join(exports, 'pinned-manifest.xml');
  await runRepo(['manifest', '-r', '-o', pinnedPath], checkout);
  const pinned = parseRepoManifest(fs.readFileSync(pinnedPath, 'utf8'), url);
  if (pinned.length !== projects.length) throw new Error('Incomplete repo sync export');
  return projects.map((project) => {
    const commit = pinned.find((entry) => entry.path === project.path)?.revision;
    const locked = lock?.projects.find((entry) => entry.path === project.path);
    if (!commit || !/^[a-f0-9]{40}$/.test(commit) || (locked && locked.commit !== commit))
      throw new Error(`Android checkout mismatch: ${project.path}`);
    return { ...project, commit };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  runRepoCommand(['--version'], process.cwd()).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
