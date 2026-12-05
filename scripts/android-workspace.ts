#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { syncAndroidRepo, type RepoCommandRunner } from './android-repo';
import { buildNativeCodeIndex } from './native-code-index';
import { checkAndroidWorkspace, checkAndroidWorkspaceIndexes } from './corpus-state';
import { getAndroidProjectBuildSignature, getAndroidSnapshotId } from './corpus-manifest';
import type { CuratedRepoConfig } from '../src/lib/curated-repos';
import {
  androidSourceTree,
  type AndroidLockedProject,
  type AndroidWorkspace,
  type AndroidWorkspaceLock,
} from '../src/lib/android/workspace';
import type { FileNode } from '../src/types';

function androidFileTree(root: string, prefix = ''): FileNode[] {
  return fs
    .readdirSync(path.join(root, prefix), { withFileTypes: true })
    .filter((entry) => entry.name !== '.git' && (entry.isDirectory() || entry.isFile()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const file = prefix ? `${prefix}/${entry.name}` : entry.name;
      return {
        name: entry.name,
        path: file,
        type: entry.isDirectory() ? 'directory' : 'file',
        ...(entry.isDirectory() ? { children: androidFileTree(root, file) } : {}),
      };
    });
}
function copyTextTree(source: string, destination: string): void {
  fs.mkdirSync(destination, { recursive: true });
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    const src = path.join(source, entry.name),
      dest = path.join(destination, entry.name);
    if (entry.isDirectory()) copyTextTree(src, dest);
    else if (entry.isFile()) {
      if (fs.statSync(src).size > 2 * 1024 * 1024) continue;
      const bytes = fs.readFileSync(src);
      if (!bytes.includes(0)) fs.writeFileSync(dest, bytes);
    }
  }
}
function pruneTextTree(root: string, progress: () => void): void {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    progress();
    const file = path.join(root, entry.name);
    if (entry.name === '.git' || (!entry.isDirectory() && !entry.isFile())) {
      fs.rmSync(file, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } else if (entry.isDirectory()) pruneTextTree(file, progress);
    else if (fs.statSync(file).size > 2 * 1024 * 1024 || fs.readFileSync(file).includes(0))
      fs.rmSync(file);
  }
}
async function indexAndroidProject(
  config: CuratedRepoConfig,
  project: AndroidLockedProject & { id: string; tree: FileNode[] },
  directory: string
): Promise<AndroidWorkspace['projects'][number]> {
  const stats = await buildNativeCodeIndex(
    path.join(directory, 'tree'),
    project.tree,
    getAndroidProjectBuildSignature(project),
    {
      outputPath: path.join(directory, 'code-index.sqlite'),
      cacheKey: JSON.stringify([config.owner, config.repo, project.path]),
      identity: { owner: config.owner, repo: config.repo, revision: project.commit },
      includeGuides: false,
    }
  );
  return { ...project, fileCount: stats.fileCount, truncatedFileCount: stats.truncatedFileCount };
}

export type AndroidBuildOptions = {
  corpusRoot?: string;
  lockRoot?: string;
  refresh?: boolean;
  reindex?: boolean;
  runRepo?: RepoCommandRunner;
};
export async function buildAndroidWorkspace(
  config: CuratedRepoConfig,
  options: AndroidBuildOptions = {}
): Promise<AndroidWorkspace> {
  if (!config.androidWorkspace) throw new Error('Not an Android workspace');
  const corpus = options.corpusRoot ?? path.resolve('repos');
  const lockRoot = options.lockRoot ?? path.resolve('src/curated/android-locks');
  const manifestRoot = path.join(corpus, config.owner, config.repo, config.revision);
  const lockPath = path.join(lockRoot, `${config.id}.json`);
  const existingLock =
    fs.existsSync(lockPath) && !options.refresh
      ? (JSON.parse(fs.readFileSync(lockPath, 'utf8')) as AndroidWorkspaceLock)
      : undefined;
  if (
    existingLock &&
    (existingLock.version !== 1 ||
      existingLock.manifestCommit !== config.revision ||
      existingLock.owner !== config.owner ||
      existingLock.repo !== config.repo)
  )
    throw new Error('Android lockfile identity changed; use --refresh');
  if (existingLock) {
    const snapshot = getAndroidSnapshotId(existingLock);
    let current: AndroidWorkspace | undefined;
    try {
      current = await checkAndroidWorkspace(config, corpus, { indexes: false, lock: existingLock });
    } catch {
      // Missing sources require a new checkout; missing indexes do not.
    }
    if (current) {
      if (!options.reindex) {
        try {
          checkAndroidWorkspaceIndexes(config, corpus, current);
          return current;
        } catch {
          // Rebuild every component from the retained pinned source trees.
        }
      }
      const artifact = path.join(manifestRoot, 'android', 'snapshots', snapshot);
      for (const [index, project] of current.projects.entries())
        current.projects[index] = await indexAndroidProject(
          config,
          project,
          path.join(artifact, 'projects', project.id)
        );
      const pointer = path.join(manifestRoot, 'android', `workspace.${process.pid}.tmp`);
      fs.writeFileSync(pointer, JSON.stringify(current));
      fs.renameSync(pointer, path.join(manifestRoot, 'android', 'workspace.json'));
      return current;
    }
  }
  const output = path.join(manifestRoot, 'android');
  fs.mkdirSync(output, { recursive: true });
  // Keep the stage on the destination filesystem so publication is a rename.
  const temporary = fs.mkdtempSync(path.join(output, '.work-'));
  const stage = path.join(temporary, 'snapshot');
  fs.mkdirSync(stage);
  try {
    const checkout = path.join(temporary, 'checkout');
    console.log(`Android ${config.displayName}: repo init and repo sync`);
    const projects = await syncAndroidRepo(config, checkout, stage, existingLock, options.runRepo);
    const downloaded: Array<{
      project: (typeof projects)[number];
      commit: string;
      id: string;
      treeRoot: string;
    }> = [];
    const ids = new Set<string>();
    const preparationStarted = Date.now();
    let lastProgress = 0;
    let scannedEntries = 0;
    const reportPreparation = (projectPath: string) => {
      const now = Date.now();
      if (now - lastProgress < 5000) return;
      lastProgress = now;
      console.log(
        `Android ${config.displayName}: preparing ${downloaded.length + 1}/${projects.length} projects; ` +
          `${scannedEntries} entries scanned; ${Math.floor((now - preparationStarted) / 1000)}s elapsed; ${projectPath}`
      );
    };
    // Move nested projects before their parents. These are renames on the same
    // filesystem; repo has already finished every checkout and copy/link mapping.
    for (const project of [...projects].sort(
      (a, b) => b.path.split('/').length - a.path.split('/').length
    )) {
      const id = project.path.replaceAll('/', '__');
      if (ids.has(id)) throw new Error(`Conflicting Android project id: ${id}`);
      ids.add(id);
      const treeRoot = path.join(stage, 'projects', id, 'tree');
      const destination = path.join(treeRoot, project.path);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      reportPreparation(project.path);
      fs.renameSync(path.join(checkout, project.path), destination);
      pruneTextTree(destination, () => {
        scannedEntries++;
        reportPreparation(project.path);
      });
      downloaded.push({ project, commit: project.commit, id, treeRoot });
    }
    console.log(
      `Android ${config.displayName}: prepared ${downloaded.length}/${projects.length} projects; ${scannedEntries} entries scanned`
    );
    console.log(`Android ${config.displayName}: copying manifest files`);
    const manifestStage = path.join(stage, 'manifest');
    copyTextTree(path.join(checkout, '.repo', 'manifests'), manifestStage);
    copyTextTree(manifestStage, manifestRoot);
    // Source trees and exported revisions are now retained in the stage. Drop
    // every Git object, extra ref, tag and repo-tool checkout before indexing.
    console.log(`Android ${config.displayName}: removing checkout Git metadata`);
    const cleanupStarted = Date.now();
    // Async removal lets the heartbeat run while a large .repo directory is deleted.
    const cleanupProgress = setInterval(() => {
      console.log(
        `Android ${config.displayName}: removing checkout Git metadata; ${Math.floor((Date.now() - cleanupStarted) / 1000)}s elapsed`
      );
    }, 5000);
    try {
      await fs.promises.rm(checkout, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 500,
      });
    } finally {
      clearInterval(cleanupProgress);
    }
    const built: AndroidWorkspace['projects'] = [];
    // No index is started until every manifest checkout has succeeded.
    console.log(
      `Android ${config.displayName}: downloads complete; indexing ${downloaded.length} projects`
    );
    for (const { project, commit, id, treeRoot } of downloaded)
      built.push(
        await indexAndroidProject(
          config,
          { ...project, commit, id, tree: androidFileTree(treeRoot) },
          path.join(stage, 'projects', id)
        )
      );
    const lock: AndroidWorkspaceLock = {
      version: 1,
      owner: config.owner,
      repo: config.repo,
      manifestCommit: config.revision,
      projects: built.map(({ path, name, url, revision, mappings, commit }) => ({
        path,
        name,
        url,
        revision,
        mappings,
        commit,
      })),
    };
    const snapshot = getAndroidSnapshotId(lock);
    const aliases = built.flatMap((project) =>
      project.mappings.map((mapping) => ({
        path: mapping.dest,
        target: mapping.src === '.' ? project.path : `${project.path}/${mapping.src}`,
      }))
    );
    const workspace: AndroidWorkspace = {
      ...lock,
      snapshot,
      projects: built,
      aliases,
      manifestTree: androidFileTree(manifestStage),
    };
    androidSourceTree(workspace); // Reject conflicting mounts before publishing.
    for (const alias of aliases) {
      const project = built.find(
        (entry) => alias.target === entry.path || alias.target.startsWith(`${entry.path}/`)
      );
      if (
        !project ||
        !fs.existsSync(path.join(stage, 'projects', project.id, 'tree', alias.target))
      )
        throw new Error(`Missing Android mapping source: ${alias.target}`);
    }
    fs.mkdirSync(path.join(output, 'snapshots'), { recursive: true });
    const snapshotPath = path.join(output, 'snapshots', snapshot);
    if (!fs.existsSync(snapshotPath)) fs.renameSync(stage, snapshotPath);
    else fs.cpSync(stage, snapshotPath, { recursive: true, force: false, errorOnExist: false });
    fs.mkdirSync(lockRoot, { recursive: true });
    const lockTemporary = `${lockPath}.${process.pid}.tmp`;
    fs.writeFileSync(lockTemporary, JSON.stringify(lock, null, 2) + '\n');
    fs.renameSync(lockTemporary, lockPath);
    const pointer = path.join(output, `workspace.${process.pid}.tmp`);
    fs.writeFileSync(pointer, JSON.stringify(workspace));
    fs.renameSync(pointer, path.join(output, 'workspace.json'));
    return workspace;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
}
