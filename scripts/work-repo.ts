import { fileURLToPath } from 'node:url';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import { syncRepositories } from './download-repos';
import { readR2Env, runAwsSync } from './deploy-r2';

// Run in a child so even process.exit() in existing deployment helpers returns
// control to work.ts, which owns and removes the checkout.
async function main() {
  const repo = CURATED_REPOS.find((entry) => entry.id === process.argv[2]);
  if (!repo) throw new Error('Expected a curated repository id.');
  const env = readR2Env();
  await syncRepositories([repo]);
  await runAwsSync(env, { repositories: [repo], preserveExistingRepositories: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
