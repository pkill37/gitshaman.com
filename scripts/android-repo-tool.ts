import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const REPO_LAUNCHER_REVISION = '83eb32ef8758d5f89bdc7237b7513e40cadd1409';
const REPO_LAUNCHER_SHA256 = '34adaa763e3e87cee4d19f426d77163e21c96e6a9aa2fd74b83b1854162b33c3';
const REPO_LAUNCHER_URL = `https://gerrit.googlesource.com/git-repo/+/${REPO_LAUNCHER_REVISION}/repo?format=TEXT`;
const projectRoot = fileURLToPath(new URL('../', import.meta.url));
const pythonCompatibilityDirectory = fileURLToPath(
  new URL('./android-repo-python', import.meta.url)
);
const digest = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');

export function repoPythonEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return {
    ...env,
    PYTHONDONTWRITEBYTECODE: '1',
    PYTHONPATH: [pythonCompatibilityDirectory, env.PYTHONPATH].filter(Boolean).join(path.delimiter),
  };
}

/** Cache the official launcher; the launcher itself installs and verifies repo. */
export async function ensureRepoLauncher(
  root = projectRoot,
  download: typeof fetch = fetch,
  checksum = REPO_LAUNCHER_SHA256
): Promise<string> {
  const launcher = path.join(
    root,
    '.cache',
    'tools',
    'android-repo',
    REPO_LAUNCHER_REVISION,
    'repo'
  );
  try {
    if (digest(await fs.readFile(launcher)) === checksum) return launcher;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  console.log(
    'Android repo is not on PATH; downloading the official launcher into .cache/tools/android-repo'
  );
  const response = await download(REPO_LAUNCHER_URL, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok)
    throw new Error(`Could not download Android repo launcher: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.text(), 'base64');
  if (digest(bytes) !== checksum) throw new Error('Android repo launcher checksum mismatch');
  await fs.mkdir(path.dirname(launcher), { recursive: true });
  const temporary = `${launcher}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, bytes, { flag: 'wx' });
    await fs.rename(temporary, launcher);
  } finally {
    await fs.rm(temporary, { force: true });
  }
  return launcher;
}
