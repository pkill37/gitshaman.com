#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { type CodeIndexBuildStats, type CodeIndexBuildLogger } from './native-code-index';
import { buildNativeCodeIndex } from './native-code-index';
import { CODE_INDEX_FILE_NAME } from '../src/lib/code-index';
import { enrichCodeIndexWithClangd } from './clangd-semantic-index';
import { isMacMetadataPath } from './corpus-runtime';
import { buildAndroidWorkspace } from './android-workspace';
import { writeCorpusManifest } from './corpus-manifest';
import type { CuratedRepoConfig } from '../src/lib/curated-repos';

type ManifestNode = {
  name: string;
  type: 'f' | 'd';
  children?: ManifestNode[];
};

type Manifest = {
  tree?: ManifestNode[];
  buildSignature?: string;
};

type FileNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: FileNode[];
};

function toFileNode(node: ManifestNode, parentPath = ''): FileNode {
  const relativePath = parentPath ? `${parentPath}/${node.name}` : node.name;
  const result: FileNode = {
    name: node.name,
    path: relativePath,
    type: node.type === 'd' ? 'directory' : 'file',
  };

  if (node.children) {
    result.children = node.children
      .filter((child) => !isMacMetadataPath(child.name))
      .map((child) => toFileNode(child, relativePath));
  }

  return result;
}

async function main(): Promise<void> {
  const started = Date.now();
  const repoDir = process.argv[2];
  const statsPath = process.argv[3];
  if (!repoDir || !statsPath) {
    throw new Error('Usage: code-index-worker.ts <repoDir> <statsPath>');
  }

  const request = process.argv[4]
    ? (JSON.parse(process.argv[4]) as {
        config: CuratedRepoConfig;
        reindex?: boolean;
        refresh?: boolean;
      })
    : undefined;
  if (request?.config.androidWorkspace) {
    fs.mkdirSync(repoDir, { recursive: true });
    // Invalidate the parent index before component work starts or can be interrupted.
    fs.writeFileSync(
      path.join(repoDir, 'repo-index-status.json'),
      JSON.stringify({ status: 'running' })
    );
    const workspace = await buildAndroidWorkspace(request.config, {
      corpusRoot: path.resolve(repoDir, '../../..'),
      reindex: request.reindex,
      refresh: request.refresh,
    });
    writeCorpusManifest(repoDir, request.config, workspace.manifestTree);
  }
  const manifestPath = path.join(repoDir, 'repo-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Manifest;
  if (!manifest.buildSignature || !Array.isArray(manifest.tree)) {
    throw new Error(`Invalid repository manifest: ${manifestPath}`);
  }
  const statusPath = path.join(repoDir, 'repo-index-status.json');
  fs.writeFileSync(
    statusPath,
    JSON.stringify({ signature: manifest.buildSignature, status: 'running' })
  );

  const logger: CodeIndexBuildLogger = {
    log: (message) => console.log(message),
    warn: (message) => console.warn(message),
  };
  const stats: CodeIndexBuildStats = await buildNativeCodeIndex(
    repoDir,
    manifest.tree.filter((node) => !isMacMetadataPath(node.name)).map((node) => toFileNode(node)),
    manifest.buildSignature,
    { logger }
  );

  const enrichmentStarted = Date.now();
  if (process.env.EXPLORAR_SKIP_SEMANTIC_ENRICHMENT !== '1') {
    logger.log('Compiler semantic enrichment');
    await enrichCodeIndexWithClangd(repoDir, stats.dbPath, logger);
  }
  if (stats.timings) stats.timings.enrichmentMs = Date.now() - enrichmentStarted;
  // Keep the output path meaningful in process listings and validate that the
  // expected index was produced before reporting success.
  if (!fs.existsSync(path.join(repoDir, CODE_INDEX_FILE_NAME))) {
    throw new Error(`Code index was not created at ${repoDir}`);
  }
  stats.durationMs = Date.now() - started;
  fs.writeFileSync(
    statusPath,
    JSON.stringify({ signature: manifest.buildSignature, status: 'complete' })
  );
  fs.writeFileSync(statsPath, `${JSON.stringify(stats)}\n`);
  logger.log(`Index complete in ${stats.durationMs}ms: ${JSON.stringify(stats.timings)}`);
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.stack || error.message : String(error));
    process.exit(1);
  }
}
