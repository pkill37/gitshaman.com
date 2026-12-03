import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildEngine } from '../packages/engine/src/native';
import { exportCompatibilityIndex } from '../packages/engine/src/compatibility';
import type { CodeIndexBuildStats, FileTreeNode } from './code-index-builder';

export async function buildNativeCodeIndex(
  root: string,
  tree: FileTreeNode[],
  signature: string,
  options: {
    includeGuides?: boolean;
    outputPath?: string;
    identity?: { owner: string; repo: string; revision: string };
  } = {}
): Promise<CodeIndexBuildStats> {
  const output = options.outputPath ?? path.join(root, 'code-index.sqlite');
  const artifact = path.join(path.dirname(output), 'engine');
  const stage = path.join(path.dirname(output), `.engine-${crypto.randomUUID()}`);
  const files: Array<{ path: string; hash: string }> = [];
  const queue = [...tree];
  let excluded = 0;
  while (queue.length) {
    const node = queue.pop()!;
    if (node.children) {
      queue.push(...node.children);
      continue;
    }
    if (node.type !== 'file') continue;
    const source = path.join(root, node.path);
    // Snapshot manifests also label symlinks as files. Do not follow them:
    // they may target directories, missing files, or paths outside the snapshot.
    if (!fs.lstatSync(source, { throwIfNoEntry: false })?.isFile()) {
      excluded++;
      continue;
    }
    const content = fs.readFileSync(source);
    if (content.includes(0)) {
      excluded++;
      continue;
    }
    files.push({
      path: node.path,
      hash: crypto.createHash('sha256').update(content).digest('hex'),
    });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  try {
    const manifest = await buildEngine({
      root,
      output: stage,
      cache: path.join(
        process.cwd(),
        '.cache/engine-parser',
        crypto.createHash('sha256').update(root).digest('hex')
      ),
      signature,
      files,
    });
    const temporary = `${output}.native-${process.pid}`;
    exportCompatibilityIndex({
      artifact: stage,
      source: root,
      output: temporary,
      manifest,
      includeGuides: options.includeGuides,
      ...(options.identity ?? {
        owner: path.basename(path.dirname(path.dirname(root))),
        repo: path.basename(path.dirname(root)),
        revision: path.basename(root),
      }),
    });
    fs.mkdirSync(path.join(artifact, 'blocks'), { recursive: true });
    for (const hash of fs.readdirSync(path.join(stage, 'blocks'))) {
      const target = path.join(artifact, 'blocks', hash);
      if (!fs.existsSync(target)) fs.renameSync(path.join(stage, 'blocks', hash), target);
    }
    fs.renameSync(temporary, output);
    fs.renameSync(path.join(stage, 'manifest.json'), path.join(artifact, 'manifest.json'));
    return {
      dbPath: output,
      fileCount: manifest.stats.fileCount,
      symbolCount: manifest.stats.symbolCount,
      edgeCount: manifest.stats.edgeCount,
      truncatedFileCount: excluded,
      durationMs: manifest.stats.durationMs,
    };
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
