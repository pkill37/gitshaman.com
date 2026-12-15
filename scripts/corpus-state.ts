import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { CODE_INDEX_VERSION, CODE_INDEX_FILE_NAME } from '../src/lib/code-index';
import { CURATED_REPOS, type CuratedRepoConfig } from '../src/lib/curated-repos';
import type { FileNode } from '../src/types';
import {
  androidSourceTree,
  safeAndroidPath,
  isAndroidExcludedProject,
  type AndroidWorkspace,
  type AndroidWorkspaceLock,
} from '../src/lib/android/workspace';
import {
  getCorpusBuildSignature,
  getCorpusSourceSignature,
  getAndroidProjectBuildSignature,
  getAndroidSnapshotId,
  type CorpusBuildTreeNode,
} from './corpus-manifest';
import { parseRepoManifest } from './android-manifest';
import { CORPUS_REPOS_DIR } from './static-asset-paths';

/** Shared artifact validation for ordinary repositories and Android projects. */
function checkCodeIndex(
  directory: string,
  signature: string,
  identity?: { revision: string; fileCount?: number }
): void {
  const engine = JSON.parse(fs.readFileSync(path.join(directory, 'engine/manifest.json'), 'utf8'));
  if (
    ![2, 3].includes(engine.version) ||
    engine.extractor !== 'tree-sitter-v2.1' ||
    !engine.entities ||
    engine.signature !== signature
  )
    throw new Error(`Stale engine index: ${directory}`);
  const map = JSON.parse(
    fs.readFileSync(path.join(directory, 'engine/code-map/manifest.json'), 'utf8')
  );
  if (
    map.version !== 2 ||
    map.signature !== signature ||
    !Array.isArray(map.chunks) ||
    map.chunks.some(
      (chunk: { file?: string }) =>
        !chunk.file ||
        !/^\d+\.json$/.test(chunk.file) ||
        !fs.existsSync(path.join(directory, 'engine/code-map', chunk.file))
    )
  )
    throw new Error(`Stale code map: ${directory}`);
  if (engine.version === 3) {
    const packs = Object.values(engine.packs ?? {}) as Array<{
      data: string;
      index: { hash: string };
    }>;
    if (!packs.length) throw new Error(`Missing engine packs: ${directory}`);
    for (const pack of packs) {
      for (const hash of [pack.data, pack.index?.hash]) {
        if (
          !/^[a-f0-9]{64}$/.test(hash) ||
          !fs.existsSync(path.join(directory, 'engine/packs', hash))
        )
          throw new Error(`Missing engine pack: ${directory}`);
      }
    }
  }
  const statusPath = path.join(directory, 'repo-index-status.json');
  if (fs.existsSync(statusPath)) {
    const status = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    if (status.status !== 'complete' || status.signature !== signature)
      throw new Error(`Unfinished index: ${directory}`);
  }
  const db = new Database(path.join(directory, 'code-index.sqlite'), { readonly: true });
  try {
    const metadata = db
      .prepare('SELECT Version, BuildSignature, Branch, FileCount FROM Metadata LIMIT 1')
      .get();
    if (
      metadata?.Version !== CODE_INDEX_VERSION ||
      metadata.BuildSignature !== signature ||
      (identity && metadata.Branch !== identity.revision) ||
      (identity?.fileCount !== undefined && metadata.FileCount !== identity.fileCount)
    )
      throw new Error(`Stale SQLite index: ${directory}`);
  } finally {
    db.close();
  }
}

export async function checkAndroidWorkspace(
  config: CuratedRepoConfig,
  corpusRoot: string,
  options: { indexes?: boolean; lock?: AndroidWorkspaceLock } = {}
): Promise<AndroidWorkspace> {
  const root = path.join(corpusRoot, config.owner, config.repo, config.revision, 'android');
  const workspace = JSON.parse(
    fs.readFileSync(path.join(root, 'workspace.json'), 'utf8')
  ) as AndroidWorkspace;
  if (
    workspace.version !== 1 ||
    workspace.manifestCommit !== config.revision ||
    workspace.owner !== config.owner ||
    workspace.repo !== config.repo ||
    !/^[a-f0-9]{64}$/.test(workspace.snapshot)
  )
    throw new Error(`Invalid Android snapshot: ${config.id}`);
  const lockPath = path.resolve('src/curated/android-locks', `${config.id}.json`);
  const lock =
    options.lock ??
    (fs.existsSync(lockPath)
      ? (JSON.parse(fs.readFileSync(lockPath, 'utf8')) as AndroidWorkspaceLock)
      : undefined);
  if (lock && getAndroidSnapshotId(lock) !== workspace.snapshot)
    throw new Error(`Android project locks changed: ${config.id}`);
  if (
    config.androidWorkspace &&
    (workspace.projects.length !== config.androidWorkspace.projects.length ||
      config.androidWorkspace.projects.some(
        (mount) => !workspace.projects.some((project) => project.path === mount)
      ))
  )
    throw new Error(`Incomplete Android coverage: ${config.id}`);
  const artifact = path.join(root, 'snapshots', workspace.snapshot);
  const projects = parseRepoManifest(
    fs.readFileSync(path.join(artifact, 'resolved-manifest.xml'), 'utf8'),
    config.androidWorkspace?.manifestUrl ?? `https://github.com/${config.owner}/${config.repo}`
  );
  const pinned = parseRepoManifest(
    fs.readFileSync(path.join(artifact, 'pinned-manifest.xml'), 'utf8'),
    config.androidWorkspace?.manifestUrl ?? `https://github.com/${config.owner}/${config.repo}`
  );
  if (
    [...projects, ...pinned, ...workspace.projects].some((project) =>
      isAndroidExcludedProject(project.path)
    )
  )
    throw new Error(
      `Excluded external, prebuilts, and kernel/prebuilts project in Android snapshot: ${config.id}`
    );
  if (
    projects.length !== workspace.projects.length ||
    projects.some(
      (project) =>
        !workspace.projects.some(
          (entry) =>
            entry.path === project.path &&
            entry.name === project.name &&
            entry.url === project.url &&
            entry.revision === project.revision &&
            JSON.stringify(entry.mappings) === JSON.stringify(project.mappings) &&
            pinned.some((pin) => pin.path === entry.path && pin.revision === entry.commit)
        )
    )
  )
    throw new Error(`Incomplete Android manifest coverage: ${config.id}`);
  androidSourceTree(workspace);
  for (const project of workspace.projects) {
    if (!/^[a-f0-9]{40}$/.test(project.commit))
      throw new Error(`Unpinned Android project: ${project.path}`);
    const directory = path.join(
      root,
      'snapshots',
      workspace.snapshot,
      'projects',
      safeAndroidPath(project.id)
    );
    const checkTree = (nodes: FileNode[]) => {
      for (const node of nodes) {
        if (
          !fs.existsSync(path.join(directory, 'tree', safeAndroidPath(node.path, { file: true })))
        )
          throw new Error(`Missing Android source: ${node.path}`);
        if (node.children) checkTree(node.children);
      }
    };
    checkTree(project.tree);
  }
  if (options.indexes !== false) checkAndroidWorkspaceIndexes(config, corpusRoot, workspace);
  return workspace;
}

/** Validate indexes for a workspace whose source trees have already been checked. */
export function checkAndroidWorkspaceIndexes(
  config: CuratedRepoConfig,
  corpusRoot: string,
  workspace: AndroidWorkspace
): void {
  const artifact = path.join(
    corpusRoot,
    config.owner,
    config.repo,
    config.revision,
    'android',
    'snapshots',
    workspace.snapshot
  );
  for (const project of workspace.projects)
    checkCodeIndex(
      path.join(artifact, 'projects', safeAndroidPath(project.id)),
      getAndroidProjectBuildSignature(project),
      {
        revision: project.commit,
        fileCount: project.fileCount,
      }
    );
}

export type RepoCorpusState = { sourceCurrent: boolean; indexCurrent: boolean };

export async function inspectRepoCorpusState(
  repoDir: string,
  config: CuratedRepoConfig
): Promise<RepoCorpusState> {
  let android: AndroidWorkspace | undefined;
  const corpusRoot = path.resolve(repoDir, '../../..');
  let manifest: { sourceSignature?: string; buildSignature?: string; tree: CorpusBuildTreeNode[] };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(repoDir, 'repo-manifest.json'), 'utf8'));
    if (!Array.isArray(manifest.tree)) throw new Error('Missing source tree');
    const expected = getCorpusSourceSignature(config, manifest.tree);
    // Older manifests combined source and index identity. Reuse those sources even
    // when their index version or guide metadata has changed.
    const stored =
      manifest.sourceSignature ??
      (() => {
        const legacy = JSON.parse(manifest.buildSignature ?? 'null');
        if (!legacy) return undefined;
        return JSON.stringify({
          sourceVersion: 1,
          owner: legacy.owner,
          repo: legacy.repo,
          revision: legacy.revision,
          treeFingerprint: legacy.treeFingerprint,
        });
      })();
    if (stored !== expected) return { sourceCurrent: false, indexCurrent: false };
    if (config.androidWorkspace)
      android = await checkAndroidWorkspace(config, corpusRoot, { indexes: false });
  } catch {
    return { sourceCurrent: false, indexCurrent: false };
  }
  try {
    const signature = getCorpusBuildSignature(config, manifest.tree);
    if (manifest.buildSignature !== signature) throw new Error('Stale index signature');
    checkCodeIndex(repoDir, signature, { revision: config.revision });
    if (android) checkAndroidWorkspaceIndexes(config, corpusRoot, android);
    return { sourceCurrent: true, indexCurrent: true };
  } catch {
    return { sourceCurrent: true, indexCurrent: false };
  }
}

async function main(): Promise<void> {
  const missing: string[] = [];

  for (const repo of CURATED_REPOS) {
    const repoDir = path.join(CORPUS_REPOS_DIR, repo.owner, repo.repo, repo.revision);
    if (!fs.existsSync(repoDir)) continue;
    const state = await inspectRepoCorpusState(repoDir, repo);
    if (!state.sourceCurrent || !state.indexCurrent)
      missing.push(`${repo.owner}/${repo.repo}@${repo.revision}`);
  }

  if (missing.length > 0) {
    console.error(
      `Missing or stale ${CODE_INDEX_FILE_NAME} for ${missing.length} curated repo(s):`
    );
    for (const repo of missing) {
      console.error(`- ${repo}`);
    }
    console.error('\nRun npm run corpus:sync to rebuild missing indexes.');
    process.exit(1);
  }

  console.log(`All cached curated repos have current sources and indexes.`);
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
}
