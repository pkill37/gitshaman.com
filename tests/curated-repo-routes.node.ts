import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  CURATED_REPOS,
  getCuratedRepoPath,
  getCuratedRepoRouteParams,
  resolveCuratedRepoRoute,
} from '../src/lib/curated-repos';

test('static export includes canonical, legacy, and owner/repository paths for every curated repository', () => {
  const params = getCuratedRepoRouteParams();
  const legacyCount = CURATED_REPOS.reduce((sum, repo) => sum + (repo.legacySlugs?.length ?? 0), 0);
  assert.equal(params.length, CURATED_REPOS.length * 2 + legacyCount);
  for (const repo of CURATED_REPOS) {
    assert.ok(params.some(({ repoPath }) => repoPath.length === 1 && repoPath[0] === repo.slug));
    for (const legacySlug of repo.legacySlugs ?? []) {
      assert.ok(params.some(({ repoPath }) => repoPath.length === 1 && repoPath[0] === legacySlug));
    }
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
    for (const legacySlug of repo.legacySlugs ?? []) {
      assert.deepEqual(resolveCuratedRepoRoute([legacySlug]), { ...expected, isLegacyPath: true });
    }
  }
});

test('renamed repositories use short slugs and retain their legacy slugs', () => {
  const expectedLegacySlugs: Record<string, string> = {
    linux: 'linux-kernel',
    xnu: 'xnu-kernel',
    freebsd: 'freebsd-kernel',
    ghostbsd: 'ghostbsd-kernel',
    nextbsd: 'nextbsd-kernel',
    'nt5.1': 'nt5.1-kernel',
    freertos: 'freertos-kernel',
    little: 'little-kernel',
    zephyr: 'zephyr-rtos',
    sel4: 'sel4-microkernel',
    aosp: 'aosp-android',
    grapheneos: 'grapheneos-platform-manifest',
    lineageos: 'lineageos-android',
    gcc: 'gcc-compiler',
    llvm: 'llvm-project',
    go: 'go-language',
    glibc: 'gnu-c-library',
    typescript: 'typescript-compiler',
  };
  for (const [slug, legacySlug] of Object.entries(expectedLegacySlugs)) {
    const repo = CURATED_REPOS.find((entry) => entry.slug === slug);
    assert.ok(repo, `missing curated repository slug ${slug}`);
    assert.deepEqual(repo.legacySlugs, [legacySlug]);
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
