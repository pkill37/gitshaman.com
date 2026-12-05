import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CURATED_REPOS, type CuratedRepoConfig } from '../src/lib/curated-repos';
import { loadDeployEnv } from './deploy-env';
import { stopProcessGroup } from './process-group';

export function selectWorkRepo(args: string[]): CuratedRepoConfig {
  if (args.length !== 1) throw new Error('Usage: npm run work -- <repository-id>');
  const repo = CURATED_REPOS.find((entry) => entry.id === args[0]);
  if (!repo)
    throw new Error(
      `Unknown repository id "${args[0]}". Available ids: ${CURATED_REPOS.map((entry) => entry.id).join(', ')}`
    );
  return repo;
}

export async function workRepository(
  repo: CuratedRepoConfig,
  run: (env: NodeJS.ProcessEnv) => Promise<void>,
  root = process.cwd()
): Promise<void> {
  const directory = path.join(root, 'repos', repo.owner, repo.repo, repo.revision);
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  // An exclusive reservation protects existing snapshots and concurrent work on
  // this revision. Cleanup is authorized only after this succeeds.
  try {
    fs.mkdirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST')
      throw new Error(`Refusing to replace or delete an existing checkout: ${directory}`);
    throw error;
  }
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    cleaned = true;
    console.log(`Cleaned up ${repo.id}`);
  };
  // process.exit() and uncaught failures skip finally blocks. Exit handlers
  // must be synchronous and may only remove the paths reserved by this run.
  process.once('exit', cleanup);
  try {
    console.log(`Working on ${repo.id} in ${directory}`);
    await run({
      ...process.env,
      EXPLORAR_SKIP_SEMANTIC_ENRICHMENT: '1',
      // This checkout is deleted after this build, so its parser cache would never be reused.
      CODE_INDEX_SKIP_PARSER_CACHE: '1',
    });
  } finally {
    cleanup();
    process.removeListener('exit', cleanup);
  }
}

export function runWorkCommand(args: string[], env: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      env,
      stdio: 'inherit',
      detached: process.platform !== 'win32',
    });
    let cancelled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (signal: NodeJS.Signals) =>
      stopProcessGroup(child, signal, (error) =>
        console.error('Could not stop work command:', error)
      );
    const cancel = () => {
      cancelled = true;
      stop('SIGTERM');
      killTimer ??= setTimeout(() => stop('SIGKILL'), 5000);
    };
    const onExit = () => stop('SIGKILL');
    const cleanup = () => {
      clearTimeout(killTimer);
      process.removeListener('SIGINT', cancel);
      process.removeListener('SIGTERM', cancel);
      process.removeListener('SIGHUP', cancel);
      process.removeListener('exit', onExit);
    };
    process.on('SIGINT', cancel);
    process.on('SIGTERM', cancel);
    process.on('SIGHUP', cancel);
    // Stop the process group before workRepository's exit handler removes files.
    process.prependOnceListener('exit', onExit);
    child.once('error', (error) => {
      cleanup();
      reject(error);
    });
    child.once('close', (code, signal) => {
      stop('SIGKILL');
      cleanup();
      if (!cancelled && code === 0) resolve();
      else
        reject(new Error(`Work command ${cancelled ? 'cancelled' : `failed (${signal ?? code})`}`));
    });
  });
}

async function main() {
  const repo = selectWorkRepo(process.argv.slice(2));
  loadDeployEnv();
  // Validate credentials before downloading or building anything.
  for (const name of [
    'R2_BUCKET_NAME',
    'CLOUDFLARE_ACCOUNT_ID',
    'R2_ACCESS_KEY_ID',
    'R2_SECRET_ACCESS_KEY',
  ])
    if (!process.env[name]?.trim()) throw new Error(`Missing ${name}`);
  if (repo.androidWorkspace)
    await runWorkCommand(['--import', 'tsx', 'scripts/android-repo.ts'], process.env);
  await workRepository(repo, (env) =>
    runWorkCommand(['--import', 'tsx', 'scripts/work-repo.ts', repo.id], env)
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
