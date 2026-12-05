import os from 'node:os';

export function isMacMetadataPath(file: string): boolean {
  return file.split(/[\\/]/).some((part) => part.startsWith('._') || part === '.DS_Store');
}

export function positiveIntegerEnv(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1)
    throw new Error(`Invalid ${name}: expected a positive integer, received "${raw}"`);
  return value;
}

export function corpusRuntime() {
  const concurrency = positiveIntegerEnv(
    'CODE_INDEX_CONCURRENCY',
    Math.min(2, Math.max(1, os.availableParallelism() - 1))
  );
  return {
    concurrency,
    downloadConcurrency: positiveIntegerEnv('REPO_DOWNLOAD_CONCURRENCY', 6),
    timeoutMs: positiveIntegerEnv('CODE_INDEX_TIMEOUT_MS', 6 * 60 * 60 * 1000),
  };
}
