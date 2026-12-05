#!/usr/bin/env node
/**
 * Build-time script to download curated GitHub repositories
 * Uses `git clone` (shallow, single-branch) to fetch repositories
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { CURATED_REPOS, type CuratedRepoConfig, toRepoKey } from '../src/lib/curated-repos';
import { inspectRepoCorpusState } from './corpus-state';
import {
  writeCorpusManifest,
  updateCorpusManifest,
  getCorpusBuildSignature,
} from './corpus-manifest';
import { CODE_INDEX_FILE_NAME } from '../src/lib/code-index';
import { type CodeIndexBuildLogger, type CodeIndexBuildStats } from './native-code-index';

import type { FileNode } from '../src/types';
export { inspectRepoCorpusState } from './corpus-state';
import { CORPUS_REPOS_DIR } from './static-asset-paths';
import { fmtDuration, runPhase } from './tqdm';
import { corpusRuntime, isMacMetadataPath, positiveIntegerEnv } from './corpus-runtime';
import { runIndexCommand } from './process-group';

type ScriptOptions = {
  only: string[]; // entries like "owner/repo" or "owner/repo@revision"
  skip: string[]; // entries like "owner/repo"
  depth: number;
  list: boolean;
  reindex: boolean;
  android?: boolean;
  refresh?: boolean;
};

type RepoCodeIndexStats = CodeIndexBuildStats & {
  owner: string;
  repo: string;
  revision: string;
};

type CodeIndexRunStats = {
  repoCount: number;
  totalDurationMs: number;
  totalFileCount: number;
  totalSymbolCount: number;
  totalEdgeCount: number;
  totalTruncatedFileCount: number;
  repos: RepoCodeIndexStats[];
  wallDurationMs?: number;
  downloadWallDurationMs?: number;
  failures?: Array<{ owner: string; repo: string; phase: string; error: string }>;
  downloads?: Array<{
    owner: string;
    repo: string;
    revision: string;
    durationMs: number;
    status: string;
    timings?: Record<string, number>;
  }>;
};

type BuildLogger = CodeIndexBuildLogger & {
  error: (message: string) => void;
  flush: () => void;
};

const REPOS_DIR = CORPUS_REPOS_DIR;
const DEFAULT_GIT_RETRY_ATTEMPTS = 3;
const DEFAULT_GIT_RETRY_BASE_DELAY_MS = 2_000;

// File extensions that cannot be rendered in Monaco. Removed at clone time so
// they don't appear in the file tree or inflate the Cloudflare file count.
const BINARY_EXTENSIONS = new Set([
  '.o',
  '.a',
  '.so',
  '.dylib',
  '.dll',
  '.exe',
  '.elf',
  '.bin',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.ico',
  '.bmp',
  '.webp',
  '.tiff',
  '.tif',
  '.svg',
  '.mp3',
  '.mp4',
  '.wav',
  '.ogg',
  '.flac',
  '.avi',
  '.mov',
  '.mkv',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.bz2',
  '.xz',
  '.7z',
  '.rar',
  '.pyc',
  '.pyo',
  '.pyd',
  '.class',
  '.jar',
  '.war',
  '.wasm',
  '.bc', // LLVM bitcode (binary — distinct from .bc text source in some projects)
]);

export function parseArgs(argv: string[]): ScriptOptions {
  const only: string[] = [];
  const skip: string[] = [];
  let depth = 1;
  let list = false;
  let reindex = false;
  let android = false;
  let refresh = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';

    if (arg === '--refresh') {
      refresh = true;
      continue;
    }

    if (arg === '--android') {
      android = true;
      continue;
    }

    if (arg === '--list') {
      list = true;
      continue;
    }

    if (arg === '--reindex') {
      reindex = true;
      continue;
    }

    if (arg === '--only' || arg.startsWith('--only=')) {
      const value = arg.includes('=') ? arg.split('=').slice(1).join('=') : (argv[++i] ?? '');
      if (value) only.push(value);
      continue;
    }

    if (arg === '--skip' || arg.startsWith('--skip=')) {
      const value = arg.includes('=') ? arg.split('=').slice(1).join('=') : (argv[++i] ?? '');
      if (value) skip.push(value);
      continue;
    }

    if (arg === '--depth' || arg.startsWith('--depth=')) {
      const value = arg.includes('=') ? arg.split('=').slice(1).join('=') : (argv[++i] ?? '');
      const parsed = Number.parseInt(value, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --depth value: "${value}" (expected integer >= 1)`);
      }
      depth = parsed;
      continue;
    }
  }

  return { only, skip, depth, list, reindex, android, refresh };
}

function parseRepoSelector(selector: string): { key: string; branchOverride?: string } {
  // "owner/repo" or "owner/repo@revision"
  const [repoPart, branchPart] = selector.split('@');
  const key = (repoPart ?? '').trim();
  const branchOverride = (branchPart ?? '').trim() || undefined;
  return { key, branchOverride };
}

export function selectRepos(opts: ScriptOptions): CuratedRepoConfig[] {
  const skipSet = new Set(opts.skip.map((s) => parseRepoSelector(s).key));
  const onlySelectors = opts.only.map((s) => parseRepoSelector(s));
  const onlyKeySet = new Set(onlySelectors.map((s) => s.key));
  const branchOverrides = new Map(
    onlySelectors.filter((s) => s.branchOverride).map((s) => [s.key, s.branchOverride!] as const)
  );

  const selectedRepos: CuratedRepoConfig[] =
    opts.only.length > 0
      ? CURATED_REPOS.filter((r) => onlyKeySet.has(toRepoKey(r.owner, r.repo)))
      : [...CURATED_REPOS];

  return selectedRepos
    .filter((r) => !opts.android || r.androidWorkspace)
    .filter((r) => !skipSet.has(toRepoKey(r.owner, r.repo)))
    .map((r) => {
      const override = branchOverrides.get(toRepoKey(r.owner, r.repo));
      return override ? { ...r, ref: override, revision: override } : r;
    });
}

function isCommitSha(ref: string): boolean {
  return /^[0-9a-f]{40}$/i.test(ref);
}

/**
 * Run a command and resolve on exit 0. Output is piped (not inherited) so
 * parallel invocations don't produce interleaved terminal noise; stderr is
 * captured and included in the thrown error on failure.
 */
async function runCommand(
  cmd: string,
  args: string[],
  cwd?: string,
  stdin?: string,
  extraEnv?: NodeJS.ProcessEnv
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      stdio: ['pipe', 'ignore', 'pipe'],
      env: {
        ...process.env,
        ...extraEnv,
        GIT_TERMINAL_PROMPT: '0',
      },
    });

    let stderr = '';
    child.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
    if (stdin !== undefined) {
      child.stdin?.end(stdin);
    } else {
      child.stdin?.end();
    }

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`Command failed (${code}): ${cmd} ${args.join(' ')}\n${stderr.trim()}`));
    });
  });
}

function getGitRetryAttempts(): number {
  return positiveIntegerEnv('GIT_DOWNLOAD_RETRY_ATTEMPTS', DEFAULT_GIT_RETRY_ATTEMPTS);
}

function getGitRetryBaseDelayMs(): number {
  return positiveIntegerEnv('GIT_DOWNLOAD_RETRY_BASE_DELAY_MS', DEFAULT_GIT_RETRY_BASE_DELAY_MS);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function fmtCount(value: number): string {
  return value.toLocaleString('en-US');
}

function fmtRepo(config: Pick<CuratedRepoConfig, 'owner' | 'repo' | 'revision'>): string {
  return `${config.owner}/${config.repo}@${config.revision}`;
}

function summarizeCodeIndexStats(repos: RepoCodeIndexStats[]): CodeIndexRunStats {
  return {
    repoCount: repos.length,
    totalDurationMs: repos.reduce((total, repo) => total + repo.durationMs, 0),
    totalFileCount: repos.reduce((total, repo) => total + repo.fileCount, 0),
    totalSymbolCount: repos.reduce((total, repo) => total + repo.symbolCount, 0),
    totalEdgeCount: repos.reduce((total, repo) => total + repo.edgeCount, 0),
    totalTruncatedFileCount: repos.reduce((total, repo) => total + repo.truncatedFileCount, 0),
    repos,
  };
}

function writeCodeIndexStats(stats: CodeIndexRunStats): void {
  const outputPath =
    process.env.CODE_INDEX_STATS_PATH?.trim() || path.resolve('.cache/code-index/report.json');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(stats, null, 2)}\n`);
  fs.renameSync(temporary, outputPath);
}

async function runWithRetries<T>(
  label: string,
  operation: () => Promise<T>,
  attempts: number,
  baseDelayMs: number,
  logger: Pick<BuildLogger, 'warn'> = console
): Promise<T> {
  let lastError: unknown;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt >= attempts) {
        break;
      }

      const delayMs = baseDelayMs * 2 ** (attempt - 1);
      const message = error instanceof Error ? error.message : String(error);
      logger.warn(
        `   ${label} failed on attempt ${attempt}/${attempts}: ${message}. Retrying in ${(
          delayMs / 1000
        ).toFixed(delayMs >= 10_000 ? 0 : 1)}s...`
      );
      await sleep(delayMs);
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/**
 * Run tasks with bounded concurrency. Each element of `tasks` is a
 * zero-argument async function; at most `limit` run simultaneously.
 */
async function runWithConcurrency(tasks: (() => Promise<void>)[], limit: number): Promise<void> {
  const queue = [...tasks];
  async function worker(): Promise<void> {
    while (queue.length > 0) {
      await queue.shift()!();
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

async function buildCodeIndexInWorker(
  prepared: PreparedRepo,
  logger: Pick<BuildLogger, 'log' | 'warn'>
): Promise<CodeIndexBuildStats> {
  const { repoDir, config, reindex, refresh } = prepared;
  const statsPath = path.join(
    os.tmpdir(),
    `explorar-code-index-${process.pid}-${path.basename(path.dirname(repoDir))}-${path.basename(repoDir)}.json`
  );
  try {
    const runtime = corpusRuntime();
    await runIndexCommand({
      command: process.execPath,
      args: [
        '--import',
        'tsx',
        fileURLToPath(new URL('./code-index-worker.ts', import.meta.url)),
        repoDir,
        statsPath,
        JSON.stringify({ config, reindex, refresh }),
      ],
      timeoutMs: runtime.timeoutMs,
      log: (message) => console.log(`[${path.basename(path.dirname(repoDir))}] ${message}`),
    });
    return JSON.parse(fs.readFileSync(statsPath, 'utf8')) as CodeIndexBuildStats;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`   Code index worker failed: ${message}`);
    throw error;
  } finally {
    if (fs.existsSync(statsPath)) fs.rmSync(statsPath, { force: true });
  }
}

/** Read HEAD commit SHA from an already-cloned (still has .git) directory. */
async function getLocalSHA(repoDir: string): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn('git', ['-C', repoDir, 'rev-parse', 'HEAD'], {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let output = '';
    child.stdout?.on('data', (d: Buffer) => (output += d.toString()));
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? output.trim() || null : null));
  });
}

function pruneStaleBranchDownloads(repos: CuratedRepoConfig[]): void {
  const allowedBranchesByRepo = new Map<string, Set<string>>();

  for (const repo of repos) {
    const key = toRepoKey(repo.owner, repo.repo);
    const allowed = allowedBranchesByRepo.get(key) ?? new Set<string>();
    allowed.add(repo.revision);
    allowedBranchesByRepo.set(key, allowed);
  }

  for (const [repoKey, allowedBranches] of allowedBranchesByRepo) {
    const [owner, repo] = repoKey.split('/');
    if (!owner || !repo) continue;

    const repoRoot = path.join(REPOS_DIR, owner, repo);
    if (!fs.existsSync(repoRoot)) continue;

    for (const entry of fs.readdirSync(repoRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (allowedBranches.has(entry.name)) continue;

      const stalePath = path.join(repoRoot, entry.name);
      fs.rmSync(stalePath, { recursive: true, force: true });
      console.log(`Pruned stale repo download: ${owner}/${repo}@${entry.name}`);
    }
  }
}

/**
 * Clone a repository (single branch, shallow, partial) into a directory.
 * Returns the HEAD commit SHA recorded before .git is removed.
 *
 * Fetch a shallow snapshot. Checkout hydrates its blobs, including assets that
 * will subsequently be pruned; blob filtering does not make this tree-only.
 */
async function gitCloneShallow(
  config: CuratedRepoConfig,
  repoDir: string,
  depth: number,
  logger: Pick<BuildLogger, 'warn'>
): Promise<string | null> {
  const { owner, repo, revision } = config;
  const parentDir = path.dirname(repoDir);
  fs.mkdirSync(parentDir, { recursive: true });

  const repoUrl = `https://github.com/${owner}/${repo}.git`;
  const retryAttempts = getGitRetryAttempts();
  const retryBaseDelayMs = getGitRetryBaseDelayMs();

  const removePartialCheckout = () => {
    if (fs.existsSync(repoDir)) {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  };

  const cloneOnce = async (): Promise<string | null> => {
    removePartialCheckout();

    if (isCommitSha(revision)) {
      logger.warn(`   Fetching pinned commit ${revision.slice(0, 12)} from ${repoUrl}`);
      fs.mkdirSync(repoDir, { recursive: true });
      await runCommand('git', ['init'], repoDir);
      await runCommand('git', ['remote', 'add', 'origin', repoUrl], repoDir);

      await runCommand(
        'git',
        [
          '-c',
          'http.version=HTTP/1.1',
          'fetch',
          '--depth',
          String(depth),
          '--filter=blob:none',
          'origin',
          revision,
        ],
        repoDir
      );
      await runCommand('git', ['checkout', '--detach', 'FETCH_HEAD'], repoDir);
    } else {
      const cloneArgs = [
        '-c',
        'advice.detachedHead=false',
        '-c',
        'http.version=HTTP/1.1',
        'clone',
        '--filter=blob:none',
        '--depth',
        String(depth),
        '--single-branch',
        '--branch',
        revision,
        repoUrl,
        repoDir,
      ];

      logger.warn(`   Running git clone for ${owner}/${repo}@${revision}`);
      await runCommand('git', cloneArgs);
    }

    // Capture SHA before deleting .git — used for future staleness checks.
    const sha = await getLocalSHA(repoDir);

    const gitDir = path.join(repoDir, '.git');
    if (fs.existsSync(gitDir)) {
      fs.rmSync(gitDir, { recursive: true, force: true });
    }

    return sha;
  };

  return runWithRetries(
    `git clone ${owner}/${repo}@${revision}`,
    cloneOnce,
    retryAttempts,
    retryBaseDelayMs,
    logger
  );
}

function createRepoLogger(): BuildLogger {
  const lines: string[] = [];

  return {
    log(message: string) {
      lines.push(message);
    },
    warn(message: string) {
      lines.push(message);
    },
    error(message: string) {
      lines.push(message);
    },
    flush() {
      if (lines.length === 0) {
        return;
      }
      console.log(lines.join('\n'));
      lines.length = 0;
    },
  };
}

const immediateLogger: BuildLogger = {
  log(message: string) {
    console.log(message);
  },
  warn(message: string) {
    console.warn(message);
  },
  error(message: string) {
    console.error(message);
  },
  flush() {},
};

/**
 * Build the file tree, optionally pruning binary assets during the same walk.
 */
export function buildFileTree(
  dirPath: string,
  basePath = '',
  options: { pruneBinaries?: boolean; onPruned?: () => void } = {}
): FileNode[] {
  const nodes: FileNode[] = [];

  if (!fs.existsSync(dirPath)) {
    return nodes;
  }

  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  // Sort: directories first, then files
  entries.sort((a, b) => {
    if (a.isDirectory() && !b.isDirectory()) return -1;
    if (!a.isDirectory() && b.isDirectory()) return 1;
    return a.name.localeCompare(b.name);
  });

  for (const entry of entries) {
    if (entry.name === '.git' || isMacMetadataPath(entry.name)) continue;

    const fullPath = path.join(dirPath, entry.name);
    const relativePath = basePath ? `${basePath}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      const children = buildFileTree(fullPath, relativePath, options);
      nodes.push({
        name: entry.name,
        path: relativePath,
        type: 'directory',
        children,
      });
    } else {
      if (options.pruneBinaries && BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        fs.rmSync(fullPath);
        options.onPruned?.();
        continue;
      }
      nodes.push({
        name: entry.name,
        path: relativePath,
        type: 'file',
      });
    }
  }

  return nodes;
}

function countFileTree(nodes: FileNode[]): { files: number; directories: number } {
  let files = 0;
  let directories = 0;
  for (const node of nodes) {
    if (node.type === 'directory') {
      directories++;
      const childCounts = countFileTree(node.children ?? []);
      files += childCounts.files;
      directories += childCounts.directories;
    } else {
      files++;
    }
  }
  return { files, directories };
}

type PreparedRepo = {
  config: CuratedRepoConfig;
  repoDir: string;
  timings?: Record<string, number>;
  reindex?: boolean;
  refresh?: boolean;
};

async function prepareRepo(
  config: CuratedRepoConfig,
  depth: number = 1,
  logger: BuildLogger = immediateLogger,
  options: { reindex?: boolean; refresh?: boolean } = {}
): Promise<PreparedRepo | null> {
  const { owner, repo, revision } = config;
  const startedAt = Date.now();
  const repoDir = path.join(REPOS_DIR, owner, repo, revision);
  logger.log(`\nRepo ${owner}/${repo}@${revision}`);

  if (!fs.existsSync(REPOS_DIR)) {
    fs.mkdirSync(REPOS_DIR, { recursive: true });
  }

  const corpusState = await inspectRepoCorpusState(repoDir, config);
  const refreshAndroid = Boolean(options.refresh && config.androidWorkspace);
  const timings: Record<string, number> = { inspectMs: Date.now() - startedAt };
  logger.log(
    `   Corpus state: source=${corpusState.sourceCurrent ? 'current' : 'stale/missing'}, index=${
      corpusState.indexCurrent ? 'current' : 'stale/missing'
    }${options.reindex ? ', reindex requested' : ''}`
  );
  if (
    corpusState.sourceCurrent &&
    corpusState.indexCurrent &&
    !options.reindex &&
    !refreshAndroid
  ) {
    logger.log(
      `skip: ${owner}/${repo}@${revision} pinned build matches (${fmtDuration(Date.now() - startedAt)})`
    );
    return null;
  }

  if (config.androidWorkspace) {
    // The index worker owns the entire workspace build, including component indexes.
    return { config, repoDir, timings, ...options };
  }
  if (corpusState.sourceCurrent) {
    updateCorpusManifest(repoDir, config);
    logger.log(`   Source current; rebuilding ${CODE_INDEX_FILE_NAME}`);
    return { config, repoDir, timings, ...options };
  }

  try {
    await runCommand('git', ['--version']);

    logger.log(`   Cloning to: ${repoDir}`);
    let phaseStarted = Date.now();
    const sha = await gitCloneShallow(config, repoDir, depth, logger);
    timings.cloneMs = Date.now() - phaseStarted;
    logger.log(`   Clone complete${sha ? ` (${sha.slice(0, 8)})` : ''}`);

    logger.log(`   Pruning binary assets and building file tree...`);
    phaseStarted = Date.now();
    let removed = 0;
    const tree = buildFileTree(repoDir, '', { pruneBinaries: true, onPruned: () => removed++ });
    logger.log(`   Pruned ${fmtCount(removed)} binary file(s)`);
    const treeCounts = countFileTree(tree);
    timings.treeMs = Date.now() - phaseStarted;
    logger.log(
      `   File tree built: ${fmtCount(treeCounts.files)} files, ${fmtCount(treeCounts.directories)} directories, ${fmtCount(
        tree.length
      )} root entries`
    );
    const buildSignature = getCorpusBuildSignature(config, tree);
    logger.log(`   Build signature: ${buildSignature.slice(0, 12)}…`);
    phaseStarted = Date.now();
    writeCorpusManifest(repoDir, config, tree);
    timings.manifestMs = Date.now() - phaseStarted;

    logger.log(`ready: ${owner}/${repo}@${revision} (${fmtDuration(Date.now() - startedAt)})`);
    return { config, repoDir, timings };
  } catch (error) {
    if (fs.existsSync(repoDir)) {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
    const message = error instanceof Error ? error.stack || error.message : String(error);
    logger.error(`ERROR ${owner}/${repo}@${revision}: ${message}`);
    throw error;
  }
}

async function indexPreparedRepo(
  prepared: PreparedRepo,
  logger: BuildLogger = immediateLogger
): Promise<RepoCodeIndexStats> {
  const { config } = prepared;
  try {
    // Android component downloads and indexes precede the manifest's own index.
    const codeIndexStats = await buildCodeIndexInWorker(prepared, logger);
    return {
      ...codeIndexStats,
      owner: config.owner,
      repo: config.repo,
      revision: config.revision,
    };
  } catch (error) {
    // Indexing is an enrichment step. Preserve the downloaded source snapshot
    // so guide validation and a later retry can still use it when a native
    // analyzer or SQLite worker fails.
    logger.warn(
      `   Preserving source snapshot after code-index failure: ${config.owner}/${config.repo}@${config.revision}`
    );
    throw error;
  }
}

export async function syncRepositories(
  finalRepos: CuratedRepoConfig[],
  opts: { depth?: number; reindex?: boolean; refresh?: boolean; prune?: boolean } = {}
): Promise<void> {
  const runtime = corpusRuntime();
  const failures: NonNullable<CodeIndexRunStats['failures']> = [];
  const downloads: NonNullable<CodeIndexRunStats['downloads']> = [];
  let downloadWallDurationMs = 0;
  let indexStartedAt = 0;

  console.log('Repository download process starting...');
  console.log(`Target directory: ${REPOS_DIR}`);
  console.log(`Clone mode: --filter=blob:none --single-branch --depth ${opts.depth ?? 1}`);
  console.log(`Download concurrency: ${runtime.downloadConcurrency}`);
  console.log(`Code index concurrency: ${runtime.concurrency}`);
  console.log('Parser mode: serial C99 indexer');
  console.log(`Index timeout: ${fmtDuration(runtime.timeoutMs)}`);
  console.log(
    `Performance report: ${process.env.CODE_INDEX_STATS_PATH?.trim() || path.resolve('.cache/code-index/report.json')}`
  );
  console.log(`CPU parallelism: ${os.availableParallelism()}`);
  console.log(
    `Retry policy: ${getGitRetryAttempts()} attempt(s) with exponential backoff from ${getGitRetryBaseDelayMs()}ms`
  );

  if (!fs.existsSync(REPOS_DIR)) {
    fs.mkdirSync(REPOS_DIR, { recursive: true });
  }
  const codeIndexStats: RepoCodeIndexStats[] = [];
  const saveReport = () =>
    writeCodeIndexStats({
      ...summarizeCodeIndexStats(codeIndexStats),
      wallDurationMs: indexStartedAt ? Date.now() - indexStartedAt : 0,
      downloadWallDurationMs,
      failures,
      downloads,
    });

  if (opts.prune)
    await runPhase(
      '🧹 Prune stale branches',
      () => {
        pruneStaleBranchDownloads(finalRepos);
      },
      `${finalRepos.length} repo targets`
    );

  console.log('\nFinal curated repo plan:');
  for (const repo of finalRepos) {
    console.log(`   - ${repo.owner}/${repo.repo}@${repo.revision}`);
  }

  let completedRepos = 0;
  let startedRepos = 0;
  let changedRepos = 0;
  let skippedRepos = 0;
  let failedRepos = 0;
  const preparedRepos: PreparedRepo[] = [];
  const downloadStartedAt = Date.now();
  const downloadTasks = finalRepos.map((repo) => async () => {
    const logger = createRepoLogger();
    const repoLabel = fmtRepo(repo);
    const startedAt = Date.now();
    let status = 'failed';
    let timings: Record<string, number> | undefined;
    const started = ++startedRepos;
    console.log(
      `   [download ${started}/${finalRepos.length}] start ${repoLabel} (active ${
        startedRepos - completedRepos
      }/${runtime.downloadConcurrency})`
    );
    try {
      logger.log(`\nStarting ${repoLabel}`);
      const prepared = await prepareRepo(repo, opts.depth, logger, {
        reindex: opts.reindex,
        refresh: opts.refresh,
      });
      if (prepared) {
        status = 'prepared';
        timings = prepared.timings;
        preparedRepos.push(prepared);
        changedRepos++;
        logger.log(
          repo.androidWorkspace
            ? '   Android workspace queued for index worker'
            : '   Download result: source prepared for indexing'
        );
      } else {
        status = 'current';
        skippedRepos++;
        logger.log(`   Download result: skipped/current`);
      }
    } catch (error) {
      failedRepos++;
      const message = error instanceof Error ? error.message : String(error);
      failures.push({ owner: repo.owner, repo: repo.repo, phase: 'download', error: message });
      logger.error(`   Download result: failed (${message})`);
      // Error already logged inside the repo transcript; continue with remaining repos.
    } finally {
      downloads.push({
        owner: repo.owner,
        repo: repo.repo,
        revision: repo.revision,
        status,
        durationMs: Date.now() - startedAt,
        timings,
      });
      downloadWallDurationMs = Date.now() - downloadStartedAt;
      saveReport();
      logger.flush();
      completedRepos++;
      console.log(
        `   [download ${completedRepos}/${finalRepos.length}] done ${repoLabel} in ${fmtDuration(
          Date.now() - startedAt
        )} (prepared ${changedRepos}, skipped ${skippedRepos}, failed ${failedRepos}, active ${
          startedRepos - completedRepos
        })`
      );
    }
  });

  await runPhase(
    '📦 Curated repo sync',
    async () => {
      await runWithConcurrency(downloadTasks, runtime.downloadConcurrency);
    },
    `${finalRepos.length} repos @ download concurrency ${runtime.downloadConcurrency}`
  );

  console.log(
    `   Download summary: ${changedRepos} prepared, ${skippedRepos} skipped/current, ${failedRepos} failed`
  );

  let indexedRepos = 0;
  let failedIndexes = 0;
  let startedIndexRepos = 0;
  // Publish small snapshots first in serial mode. Parallel mode starts large
  // snapshots first to reduce the tail of the worker queue.
  const manifestSizes = new Map(
    preparedRepos.map((prepared) => [
      prepared,
      fs.existsSync(path.join(prepared.repoDir, 'repo-manifest.json'))
        ? fs.statSync(path.join(prepared.repoDir, 'repo-manifest.json')).size
        : 0,
    ])
  );
  preparedRepos.sort((a, b) =>
    runtime.concurrency === 1
      ? manifestSizes.get(a)! - manifestSizes.get(b)!
      : manifestSizes.get(b)! - manifestSizes.get(a)!
  );
  if (preparedRepos.length && !process.env.GITSHAMAN_INDEXER?.trim()) {
    await runIndexCommand({
      command: process.execPath,
      args: [fileURLToPath(new URL('./build-engine.mjs', import.meta.url))],
      timeoutMs: runtime.timeoutMs,
      log: console.log,
    });
  }
  indexStartedAt = Date.now();
  const indexTasks = preparedRepos.map((prepared) => async () => {
    const logger = createRepoLogger();
    const repoLabel = fmtRepo(prepared.config);
    const startedAt = Date.now();
    const started = ++startedIndexRepos;
    console.log(`   [index ${started}/${preparedRepos.length}] start ${repoLabel}`);
    try {
      logger.log(`\nIndexing ${repoLabel}`);
      const stats = await indexPreparedRepo(prepared, logger);
      codeIndexStats.push(stats);
      logger.log(
        `   Index result: ${fmtCount(stats.fileCount)} files, ${fmtCount(stats.symbolCount)} symbols, ${fmtCount(
          stats.edgeCount
        )} edges, ${fmtDuration(stats.durationMs)}`
      );
    } catch (error) {
      failedIndexes++;
      const message = error instanceof Error ? error.message : String(error);
      failures.push({
        owner: prepared.config.owner,
        repo: prepared.config.repo,
        phase: 'index',
        error: message,
      });
      logger.warn(`Index failed: ${message}`);
    } finally {
      logger.flush();
      indexedRepos++;
      saveReport();
      console.log(
        `   [index ${indexedRepos}/${preparedRepos.length}] done ${repoLabel} in ${fmtDuration(
          Date.now() - startedAt
        )}`
      );
    }
  });

  await runPhase(
    '⚙️ Build code indexes',
    async () => {
      await runWithConcurrency(indexTasks, runtime.concurrency);
    },
    `${preparedRepos.length} repos @ index concurrency ${runtime.concurrency}`
  );

  const summary = summarizeCodeIndexStats(codeIndexStats);
  saveReport();
  console.log(
    `Index elapsed: ${fmtDuration(Date.now() - indexStartedAt)}; ${summary.repoCount} succeeded, ${failedIndexes} failed`
  );
  if (summary.repoCount > 0) {
    console.log(
      `\nCode indexing worker time (summed): ${fmtDuration(summary.totalDurationMs)} across ${summary.repoCount} repo(s), ${summary.totalFileCount} files, ${summary.totalSymbolCount} symbols, ${summary.totalEdgeCount} edges`
    );
  } else {
    console.log(
      `\nNo indexes built (${failedIndexes ? 'index failures' : 'corpus cache current'}).`
    );
  }

  if (failures.length) {
    throw new Error(
      `Corpus sync failed: ${failedRepos} download(s), ${failedIndexes} index(es). See performance report for details.`
    );
  }

  console.log('\nRepository download process complete.');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const repos = selectRepos(opts);
  if (opts.list) {
    for (const repo of repos) console.log(`${repo.owner}/${repo.repo}@${repo.revision}`);
    return;
  }
  await syncRepositories(repos, { ...opts, prune: true });
}

import { fileURLToPath } from 'url';
const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((error) => {
    console.error('Fatal error:', error);
    process.exit(1);
  });
}

export { CURATED_REPOS };
