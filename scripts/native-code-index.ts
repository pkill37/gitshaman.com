import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildEngine } from '../packages/engine/src/native';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';
import type { FileNode } from '../src/types';
import { isMacMetadataPath } from './corpus-runtime';
import { packEngineBlocks } from './pack-engine-blocks';
import { buildCodeMap } from './build-code-map';

export type CodeIndexBuildStats = {
  dbPath: string;
  durationMs: number;
  fileCount: number;
  symbolCount: number;
  edgeCount: number;
  truncatedFileCount: number;
  timings?: {
    scanMs: number;
    engineMs: number;
    parseAndInsertMs?: number;
    resolveMs?: number;
    artifactsMs?: number;
    exportMs: number;
    packMs?: number;
    publishMs: number;
    cleanupMs: number;
    enrichmentMs?: number;
  };
  parsedFiles?: number;
  reusedFiles?: number;
  sourceBytes?: number;
};

export type CodeIndexBuildLogger = {
  log: (message: string) => void;
  warn: (message: string) => void;
};

export async function buildNativeCodeIndex(
  root: string,
  tree: FileNode[],
  signature: string,
  options: {
    includeGuides?: boolean;
    outputPath?: string;
    cacheKey?: string;
    identity?: { owner: string; repo: string; revision: string };
    logger?: { log: (message: string) => void };
  } = {}
): Promise<CodeIndexBuildStats> {
  const started = Date.now();
  const log = options.logger?.log ?? (() => undefined);
  const output = options.outputPath ?? path.join(root, 'code-index.sqlite');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  const stage = fs.mkdtempSync(path.join(path.dirname(output), '.index-'));
  const timings: NonNullable<CodeIndexBuildStats['timings']> = {
    scanMs: 0,
    engineMs: 0,
    exportMs: 0,
    publishMs: 0,
    cleanupMs: 0,
  };
  const files: Array<{ path: string }> = [];
  const queue = [...tree];
  let result: CodeIndexBuildStats | undefined;
  try {
    log('Prepare native source scan');
    while (queue.length) {
      const node = queue.pop()!;
      if (isMacMetadataPath(node.path)) continue;
      if (node.children) {
        queue.push(...node.children);
        continue;
      }
      if (node.type !== 'file') continue;
      // The C indexer selects regular text files, hashes and parses the same bytes in one
      // serial pass. Do not stat or read source paths on the Node event loop.
      files.push({ path: node.path });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    timings.scanMs = Date.now() - started;
    log(`Native engine: ${files.length} candidate paths, C99 parser`);
    let phaseStarted = Date.now();
    const manifest = await buildEngine(
      {
        root,
        output: stage,
        cache: path.join(
          process.cwd(),
          '.cache',
          'code-index',
          'parser',
          crypto
            .createHash('sha256')
            .update(options.cacheKey ?? path.resolve(root))
            .digest('hex')
        ),
        signature,
        files,
        selectTextFiles: true,
        skipParserCache: process.env.CODE_INDEX_SKIP_PARSER_CACHE === '1',
      },
      undefined,
      options.logger ? log : undefined
    );
    timings.engineMs = Date.now() - phaseStarted;
    timings.parseAndInsertMs = manifest.stats.parseAndInsertMs;
    timings.resolveMs = manifest.stats.resolveMs;
    timings.artifactsMs = manifest.stats.artifactsMs;
    phaseStarted = Date.now();
    log(
      `SQLite export (${manifest.stats.reusedFiles} cached, ${manifest.stats.parsedFiles} parsed)`
    );
    const stagedDatabase = path.join(stage, 'code-index.sqlite');
    exportCompatibilityIndex({
      artifact: stage,
      source: root,
      output: stagedDatabase,
      manifest,
      includeGuides: options.includeGuides,
      ...(options.identity ?? {
        owner: path.basename(path.dirname(path.dirname(root))),
        repo: path.basename(path.dirname(root)),
        revision: path.basename(root),
      }),
    });
    timings.exportMs = Date.now() - phaseStarted;
    phaseStarted = Date.now();
    log('Precompute code map');
    buildCodeMap(stage, manifest);
    log('Pack engine blocks');
    const packed = packEngineBlocks(stage, manifest, log);
    timings.packMs = Date.now() - phaseStarted;
    phaseStarted = Date.now();
    log('Replace index files');
    const artifact = path.join(path.dirname(output), 'engine');
    // Rebuilds may leave the index unavailable or incomplete until the next successful run.
    fs.rmSync(artifact, { recursive: true, force: true });
    fs.mkdirSync(artifact, { recursive: true });
    fs.renameSync(path.join(stage, 'packs'), path.join(artifact, 'packs'));
    fs.renameSync(path.join(stage, 'code-map'), path.join(artifact, 'code-map'));
    fs.renameSync(stagedDatabase, output);
    fs.writeFileSync(path.join(artifact, 'manifest.json'), `${JSON.stringify(packed.manifest)}\n`);
    timings.publishMs = Date.now() - phaseStarted;
    return (result = {
      dbPath: output,
      fileCount: manifest.stats.fileCount,
      symbolCount: manifest.stats.symbolCount,
      edgeCount: manifest.stats.edgeCount,
      truncatedFileCount: manifest.stats.skippedFiles ?? 0,
      // Updated after temporary file cleanup in finally, before returning to the caller.
      durationMs: 0,
      timings,
      parsedFiles: manifest.stats.parsedFiles,
      reusedFiles: manifest.stats.reusedFiles,
      sourceBytes: manifest.stats.sourceBytes,
    });
  } catch (error) {
    log(`Native index failed: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  } finally {
    const cleanupStarted = Date.now();
    log('Clean up temporary index files');
    fs.rmSync(stage, { recursive: true, force: true });
    timings.cleanupMs = Date.now() - cleanupStarted;
    if (result) result.durationMs = Date.now() - started;
  }
}
