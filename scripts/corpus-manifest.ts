import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { CODE_INDEX_VERSION } from '../src/lib/code-index';
import type { CuratedRepoConfig } from '../src/lib/curated-repos';
import type { AndroidLockedProject, AndroidWorkspaceLock } from '../src/lib/android/workspace';
import type { FileNode } from '../src/types';

const CORPUS_BUILD_SIGNATURE_VERSION = 1;

export type CorpusBuildTreeNode = {
  name: string;
  type: 'file' | 'directory' | 'f' | 'd';
  children?: readonly CorpusBuildTreeNode[];
};

type CorpusBuildIdentity = Pick<
  CuratedRepoConfig,
  'id' | 'owner' | 'repo' | 'ref' | 'revision' | 'guideId'
>;

type NormalizedCorpusBuildTreeNode = {
  name: string;
  type: 'f' | 'd';
  children?: NormalizedCorpusBuildTreeNode[];
};

function normalizeTreeNode(node: CorpusBuildTreeNode): NormalizedCorpusBuildTreeNode {
  const type = node.type === 'directory' || node.type === 'd' ? 'd' : 'f';
  const normalized: NormalizedCorpusBuildTreeNode = {
    name: node.name,
    type,
  };

  if (node.children?.length) {
    normalized.children = node.children.map(normalizeTreeNode);
  }

  return normalized;
}

function computeCorpusTreeFingerprint(tree: readonly CorpusBuildTreeNode[]): string {
  const normalizedTree = tree.map(normalizeTreeNode);
  return crypto.createHash('sha256').update(JSON.stringify(normalizedTree)).digest('hex');
}

export function getCorpusSourceSignature(
  config: Pick<CorpusBuildIdentity, 'owner' | 'repo' | 'revision'>,
  tree: readonly CorpusBuildTreeNode[]
): string {
  return JSON.stringify({
    sourceVersion: 1,
    owner: config.owner,
    repo: config.repo,
    revision: config.revision,
    treeFingerprint: computeCorpusTreeFingerprint(tree),
  });
}

export function getAndroidProjectBuildSignature(project: AndroidLockedProject): string {
  const { path, name, url, revision, mappings, commit } = project;
  return JSON.stringify({
    project: { path, name, url, revision, mappings, commit },
    searchIndexVersion: CODE_INDEX_VERSION,
    extractor: 'tree-sitter-v2.1',
  });
}

export function getAndroidSnapshotId(lock: AndroidWorkspaceLock): string {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ lock, format: 3 }))
    .digest('hex');
}

export function getCorpusBuildSignature(
  config: CorpusBuildIdentity,
  tree: readonly CorpusBuildTreeNode[]
): string {
  return JSON.stringify({
    corpusBuildSignatureVersion: CORPUS_BUILD_SIGNATURE_VERSION,
    searchIndexVersion: CODE_INDEX_VERSION,
    id: config.id,
    owner: config.owner,
    repo: config.repo,
    ref: config.ref,
    revision: config.revision,
    guideId: config.guideId,
    treeFingerprint: computeCorpusTreeFingerprint(tree),
  });
}

export function writeCorpusManifest(
  directory: string,
  config: CuratedRepoConfig,
  tree: FileNode[]
): void {
  const compact = (node: FileNode): CorpusBuildTreeNode => ({
    name: node.name,
    type: node.type === 'directory' ? 'd' : 'f',
    ...(node.children ? { children: node.children.map(compact) } : {}),
  });
  fs.writeFileSync(
    path.join(directory, 'repo-manifest.json'),
    JSON.stringify({
      tree: tree.map(compact),
      createdAt: new Date().toISOString(),
      sourceSignature: getCorpusSourceSignature(config, tree),
      buildSignature: getCorpusBuildSignature(config, tree),
    })
  );
}

export function updateCorpusManifest(directory: string, config: CuratedRepoConfig): void {
  const filename = path.join(directory, 'repo-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(filename, 'utf8'));
  manifest.sourceSignature = getCorpusSourceSignature(config, manifest.tree);
  manifest.buildSignature = getCorpusBuildSignature(config, manifest.tree);
  fs.writeFileSync(filename, JSON.stringify(manifest));
}
