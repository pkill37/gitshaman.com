import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const usage = `Usage: npm run corpus:clean -- [options]

Lists generated repository indexes and temporary staging directories without deleting them.
  --apply           Delete the listed files and directories.
  --repo=OWNER/REPO Limit cleanup to one repository, across its revisions.
  --staging-only    Remove only abandoned .index-* staging directories.
  --include-cache   Include the shared parser cache (only with all repositories).
  --ignore-running  Include repositories marked running; use only after stopping their workers.
  --help            Show this help.

Stop indexing workers before using --apply. Repository source and source
manifests are preserved. Published indexes will need to be rebuilt with corpus:sync.`;

function directories(root) {
  try {
    if (!fs.lstatSync(root).isDirectory()) return [];
    return fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function readManifest(directory) {
  const file = path.join(directory, 'repo-manifest.json');
  try {
    const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(manifest.tree)) throw new Error('missing source tree');
    return new Set(manifest.tree.map((entry) => entry.name));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`Cannot safely inspect ${file}: ${error.message}`);
  }
}

function isRunning(directory) {
  const marker = path.join(directory, 'repo-index-status.json');
  try {
    return JSON.parse(fs.readFileSync(marker, 'utf8')).status === 'running';
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw new Error(`Cannot safely inspect ${marker}: ${error.message}`);
  }
}

function collectDirectory(directory, protectedNames, stagingOnly) {
  const targets = [];
  const generated = new Set([
    'engine',
    'code-index.sqlite',
    'code-index.sqlite-wal',
    'code-index.sqlite-shm',
    'code-index.sqlite-journal',
    'repo-index-status.json',
  ]);
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || protectedNames.has(entry.name)) continue;
    if (entry.isDirectory() && /^\.index-[a-zA-Z0-9]{6}$/.test(entry.name)) {
      targets.push(path.join(directory, entry.name));
    } else if (!stagingOnly && generated.has(entry.name)) {
      if (
        (entry.name === 'engine' &&
          entry.isDirectory() &&
          isEngineIndex(path.join(directory, 'engine'))) ||
        (entry.name !== 'engine' && entry.isFile())
      )
        targets.push(path.join(directory, entry.name));
    }
  }
  if (stagingOnly && !protectedNames.has('engine')) {
    const engine = path.join(directory, 'engine');
    if (isEngineIndex(engine))
      for (const entry of directories(engine))
        if (/^\.code-map-[a-zA-Z0-9]{6}$/.test(entry.name))
          targets.push(path.join(engine, entry.name));
  }
  return targets;
}

function isEngineIndex(directory) {
  try {
    if (!fs.lstatSync(directory).isDirectory()) return false;
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
    return [2, 3].includes(manifest.version) && manifest.extractor === 'tree-sitter-v2.1';
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof SyntaxError) return false;
    throw error;
  }
}

function androidProjects(revision) {
  const android = path.join(revision, 'android');
  if (!directories(revision).some((entry) => entry.name === 'android')) return [];
  const snapshots = path.join(android, 'snapshots');
  return directories(snapshots).flatMap((snapshot) => {
    const projects = path.join(snapshots, snapshot.name, 'projects');
    return directories(projects).map((project) => path.join(projects, project.name));
  });
}

export function cleanCorpus(root, options = {}) {
  const corpus = path.join(root, 'repos');
  const selected = options.repo;
  const actions = [];
  const skipped = [];
  for (const owner of directories(corpus)) {
    const ownerDir = path.join(corpus, owner.name);
    for (const repo of directories(ownerDir)) {
      const identity = `${owner.name}/${repo.name}`;
      if (selected && identity !== selected) continue;
      const repoDir = path.join(ownerDir, repo.name);
      for (const revision of directories(repoDir)) {
        const directory = path.join(repoDir, revision.name);
        const protectedNames = readManifest(directory);
        if (!protectedNames) continue;
        if (isRunning(directory) && !options.ignoreRunning) {
          skipped.push(directory);
          continue;
        }
        const targets = collectDirectory(directory, protectedNames, options.stagingOnly);
        for (const project of protectedNames.has('android') ? [] : androidProjects(directory))
          targets.push(...collectDirectory(project, new Set(['tree']), options.stagingOnly));
        actions.push({ directory, targets });
      }
    }
  }
  if (options.includeCache) {
    if (selected)
      throw new Error('--include-cache requires all repositories; the cache is shared.');
    if (skipped.length)
      throw new Error('Cannot clean the shared cache while repositories are marked running.');
    const cacheRoot = path.join(root, '.cache');
    const codeIndex = path.join(cacheRoot, 'code-index');
    const cache = path.join(root, '.cache', 'code-index', 'parser');
    try {
      if (
        fs.lstatSync(cacheRoot).isDirectory() &&
        fs.lstatSync(codeIndex).isDirectory() &&
        fs.lstatSync(cache).isDirectory()
      )
        actions.push({ directory: cache, targets: [cache] });
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return { actions, skipped };
}

function main(args) {
  if (args.includes('--help')) {
    console.log(usage);
    return;
  }
  const options = { apply: false, stagingOnly: false, includeCache: false, ignoreRunning: false };
  for (const arg of args) {
    if (arg === '--apply') options.apply = true;
    else if (arg === '--staging-only') options.stagingOnly = true;
    else if (arg === '--include-cache') options.includeCache = true;
    else if (arg === '--ignore-running') options.ignoreRunning = true;
    else if (arg.startsWith('--repo=') && !options.repo) {
      const repo = arg.slice('--repo='.length);
      if (
        !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
        repo.split('/').some((part) => part === '.' || part === '..')
      )
        throw new Error('Expected --repo=OWNER/REPO.');
      options.repo = repo;
    } else throw new Error(`Unknown or repeated option: ${arg}`);
  }
  const root = process.cwd();
  const { actions, skipped } = cleanCorpus(root, options);
  let count = 0;
  for (const { directory, targets } of actions) {
    if (
      options.apply &&
      directory !== path.join(root, '.cache', 'code-index', 'parser') &&
      isRunning(directory) &&
      !options.ignoreRunning
    ) {
      skipped.push(directory);
      continue;
    }
    for (const target of targets) {
      console.log(`${options.apply ? 'Removing' : 'Would remove'} ${path.relative(root, target)}`);
      if (options.apply)
        fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      count++;
    }
  }
  for (const directory of skipped)
    console.warn(
      `Skipped ${path.relative(root, directory)}: marked running. Stop the worker first; use --ignore-running only for stale markers.`
    );
  console.log(
    `${options.apply ? 'Removed' : 'Found'} ${count} item(s); ${skipped.length} repository revision(s) skipped.${options.apply ? '' : ' Use --apply to delete.'}`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
