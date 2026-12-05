import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CURATED_REPOS,
  getCuratedRepoPath,
  getCuratedRepoRouteParams,
  resolveCuratedRepoRoute,
} from '../src/lib/curated-repos';

test('static export includes canonical and owner/repository paths for every curated repository', () => {
  const params = getCuratedRepoRouteParams();
  assert.equal(params.length, CURATED_REPOS.length * 2);
  for (const repo of CURATED_REPOS) {
    assert.ok(params.some(({ repoPath }) => repoPath.length === 1 && repoPath[0] === repo.slug));
    assert.ok(
      params.some(
        ({ repoPath }) =>
          repoPath.length === 2 && repoPath[0] === repo.owner && repoPath[1] === repo.repo
      )
    );
  }
});

test('canonical and owner/repository routes resolve to the same curated repository', () => {
  for (const repo of CURATED_REPOS) {
    const expected = { config: repo, canonicalPath: getCuratedRepoPath(repo.owner, repo.repo) };
    assert.deepEqual(resolveCuratedRepoRoute([repo.slug]), { ...expected, isLegacyPath: false });
    assert.deepEqual(resolveCuratedRepoRoute([repo.owner, repo.repo]), {
      ...expected,
      isLegacyPath: true,
    });
  }
});

test('unknown repositories and invalid curated route shapes are rejected', () => {
  for (const parts of [
    [],
    ['too', 'many', 'segments'],
    ['not-a-curated-slug'],
    ['unknown', 'repo'],
  ])
    assert.equal(resolveCuratedRepoRoute(parts), null);
});
