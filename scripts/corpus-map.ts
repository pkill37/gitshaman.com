import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { EngineManifest } from '../packages/engine/src/types';
import { buildCodeMap } from './build-code-map';
import { CORPUS_REPOS_DIR } from './static-asset-paths';

function* engineDirectories(root: string): Generator<string> {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const directory = path.join(root, entry.name);
    if (entry.name === 'engine') {
      if (fs.existsSync(path.join(directory, 'manifest.json'))) yield directory;
    } else {
      yield* engineDirectories(directory);
    }
  }
}

function main(args: string[]): void {
  if (args.length === 1 && args[0] === '--help') {
    console.log(
      'Usage: npm run corpus:map -- [corpus-or-repository-directory]\nDefaults to repos/. Builds maps from existing engine indexes; no downloads or uploads.'
    );
    return;
  }
  if (args.length > 1 || args.some((arg) => arg.startsWith('-')))
    throw new Error('Expected at most one corpus or repository directory. Use --help for usage.');
  const root = path.resolve(args[0] ?? CORPUS_REPOS_DIR);
  let built = 0;
  let failed = 0;
  for (const directory of engineDirectories(root)) {
    let staging: string | undefined;
    try {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')
      ) as EngineManifest;
      if (
        ![2, 3].includes(manifest.version) ||
        !manifest.signature ||
        !manifest.documents ||
        !manifest.graph
      )
        throw new Error('Unsupported or incomplete engine manifest');
      console.log(`Building code map: ${path.relative(root, directory)}`);
      staging = fs.mkdtempSync(path.join(directory, '.code-map-'));
      buildCodeMap(directory, manifest, staging);
      const destination = path.join(directory, 'code-map');
      fs.rmSync(destination, { recursive: true, force: true });
      fs.renameSync(staging, destination);
      built++;
    } catch (error) {
      failed++;
      console.error(`${directory}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (staging) fs.rmSync(staging, { recursive: true, force: true });
    }
  }
  if (!built && !failed) throw new Error(`No existing engine indexes found in ${root}`);
  console.log(`Code maps: ${built} built, ${failed} failed.`);
  if (failed) process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
