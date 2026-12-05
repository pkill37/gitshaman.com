#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { build } from 'esbuild';
import { CORPUS_REPOS_DIR, PUBLIC_REPOS_DIR } from './static-asset-paths';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(import.meta.url);
const workers = [
  'editor/editor.worker.js',
  'language/json/json.worker.js',
  'language/css/css.worker.js',
  'language/html/html.worker.js',
  'language/typescript/ts.worker.js',
];

/** Prepare the same browser runtimes for the website and packaged CLI. */
export async function prepareBrowserAssets(destination: string): Promise<void> {
  const monaco = path.join(root, 'node_modules/monaco-editor/esm/vs');
  const monacoOutput = path.join(destination, 'monaco-editor/vs');
  fs.rmSync(monacoOutput, { recursive: true, force: true });
  await build({
    entryPoints: workers.map((file) => path.join(monaco, file)),
    outbase: monaco,
    outdir: monacoOutput,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
  await build({
    entryPoints: [path.join(root, 'packages/engine/src/worker.ts')],
    outfile: path.join(destination, 'engine/worker.js'),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
  fs.mkdirSync(path.join(destination, 'sqljs'), { recursive: true });
  for (const file of ['sql-wasm-browser.wasm', 'sql-wasm.wasm'])
    fs.copyFileSync(require.resolve(`sql.js/dist/${file}`), path.join(destination, 'sqljs', file));
  console.log(`Prepared browser assets in ${destination}`);
}

type PrepareMode = 'dev' | 'shell';

function formatTarget(targetPath: string): string {
  return path.relative(process.cwd(), targetPath) || '.';
}

function isSymlinkTo(targetPath: string, sourcePath: string): boolean {
  try {
    const stat = fs.lstatSync(targetPath);
    if (!stat.isSymbolicLink()) {
      return false;
    }

    const linkTarget = fs.readlinkSync(targetPath);
    return path.resolve(path.dirname(targetPath), linkTarget) === sourcePath;
  } catch {
    return false;
  }
}

function ensurePublicSymlink(sourceDir: string, targetDir: string): void {
  if (!fs.existsSync(sourceDir)) {
    console.warn(`Missing source for ${formatTarget(targetDir)}: ${sourceDir}`);
    return;
  }

  if (isSymlinkTo(targetDir, sourceDir)) {
    console.log(`Current ${formatTarget(targetDir)} -> ${fs.readlinkSync(targetDir)}`);
    return;
  }

  fs.rmSync(targetDir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });

  const relativeSource = path.relative(path.dirname(targetDir), sourceDir);
  fs.symlinkSync(relativeSource, targetDir, 'dir');
  console.log(`Linked ${formatTarget(targetDir)} -> ${relativeSource}`);
}

function removePublicCorpusTarget(targetDir: string): void {
  fs.rmSync(targetDir, { recursive: true, force: true });
  console.log(`Removed ${formatTarget(targetDir)}`);
}

function parseModes(argv: string[]): Set<PrepareMode> {
  const modes = new Set<PrepareMode>();

  for (const arg of argv) {
    if (arg === '--dev') {
      modes.add('dev');
    } else if (arg === '--shell') {
      modes.add('shell');
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (modes.size === 0) {
    modes.add('shell');
  }

  return modes;
}

export async function preparePublicAssets(argv: string[] = process.argv.slice(2)): Promise<void> {
  const modes = parseModes(argv);

  if (modes.has('dev')) {
    ensurePublicSymlink(CORPUS_REPOS_DIR, PUBLIC_REPOS_DIR);
  }

  if (modes.has('shell')) {
    removePublicCorpusTarget(PUBLIC_REPOS_DIR);
  }
  await prepareBrowserAssets(path.resolve('public'));
}

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    await preparePublicAssets();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
