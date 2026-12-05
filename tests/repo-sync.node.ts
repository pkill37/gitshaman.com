import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CURATED_REPOS, parseArgs, selectRepos } from '../scripts/download-repos';

const select = (...args: string[]) => selectRepos(parseArgs(args));
const names = (repos: typeof CURATED_REPOS) => repos.map((repo) => `${repo.owner}/${repo.repo}`);

test('refresh is opt-in and preserves Android repository selection', () => {
  assert.equal(parseArgs([]).refresh, false);
  assert.equal(parseArgs(['--refresh']).refresh, true);
  assert.deepEqual(select('--android', '--refresh'), select('--android'));
  assert.deepEqual(names(select('--refresh', '--only=LineageOS/android')), ['LineageOS/android']);
});

test('Android sync selects AOSP and both distributions and excludes other curated repositories', () => {
  assert.deepEqual(names(select('--android')), [
    'aosp-mirror/platform_manifest',
    'LineageOS/android',
    'GrapheneOS/platform_manifest',
  ]);
});

test('Android sync intersects only and skip filters with Android repositories', () => {
  assert.deepEqual(names(select('--android', '--only=LineageOS/android')), ['LineageOS/android']);
  assert.deepEqual(names(select('--android', '--skip', 'LineageOS/android')), [
    'aosp-mirror/platform_manifest',
    'GrapheneOS/platform_manifest',
  ]);
  const other = CURATED_REPOS.find((repo) => !repo.androidWorkspace)!;
  assert.deepEqual(select('--android', `--only=${other.owner}/${other.repo}`), []);
  assert.deepEqual(select('--android', '--only=LineageOS/android', '--skip=LineageOS/android'), []);
});

test('ordinary corpus selection preserves all repositories and revision overrides', () => {
  assert.deepEqual(select(), CURATED_REPOS);
  const selected = select('--only=LineageOS/android@custom-revision');
  assert.equal(selected.length, 1);
  assert.equal(selected[0].revision, 'custom-revision');
  assert.equal(selected[0].ref, 'custom-revision');
});
