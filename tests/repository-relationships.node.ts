import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectRepositoryRelationships } from '../src/lib/repository-relationship-detection';
import {
  normalizeRepositoryUrl,
  mergeRelationshipCatalogs,
  type RelationshipCatalog,
} from '../src/lib/repository-relationship-types';
import { buildRepositoryExploration } from '../src/lib/repository-relationships';
import { createRepositoryVisit, recordRepositoryVisit } from '../src/lib/repository-history';
import { layoutRepositoryExploration } from '../src/lib/repository-exploration-layout';
import { CURATED_REPOS } from '../src/lib/curated-repos';
import detected from '../src/curated/relationships/detected';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateRepositoryRelationships } from '../scripts/repository-relationships';

const manifest = {
  repositoryUrl: 'https://github.com/example/source',
  revision: 'a'.repeat(40),
  evidenceUrl: 'https://github.com/example/source/blob/main/package.json',
};

test('repository identities normalize explicit clone URLs and reject non-repositories', () => {
  for (const value of [
    'git+https://github.com/Owner/Repo.git#tag',
    'git@github.com:Owner/Repo.git',
    'github:Owner/Repo',
    'ssh://git@github.com/Owner/Repo.git',
  ])
    assert.equal(normalizeRepositoryUrl(value)?.id, 'owner/repo');
  assert.equal(
    normalizeRepositoryUrl('../sibling.git', manifest.repositoryUrl)?.id,
    'example/sibling'
  );
  assert.equal(
    normalizeRepositoryUrl('https://android.googlesource.com/platform/libcore')?.id,
    'android.googlesource.com/platform/libcore'
  );
  for (const value of [
    'javascript:alert(1)',
    'react',
    '^1.0.0',
    'https://github.com/a/b/issues',
    'https://user:secret@github.com/a/b',
  ]) {
    assert.equal(normalizeRepositoryUrl(value), null, value);
  }
});

test('npm detection requires explicit Git dependencies and preserves dependency roles', () => {
  const result = detectRepositoryRelationships({
    ...manifest,
    path: 'package.json',
    content: JSON.stringify({
      dependencies: {
        a: 'github:real/library#tag',
        b: '^2',
        c: 'https://example.com/archive.tar.gz',
      },
      devDependencies: { tool: 'git+https://github.com/tools/tool.git' },
      peerDependencies: { peer: 'github:no/peer' },
    }),
  });
  assert.deepEqual(result.relationships.map((edge) => [edge.target, edge.kind]).sort(), [
    ['real/library', 'dependency'],
    ['tools/tool', 'dev-dependency'],
  ]);
  assert.ok(result.relationships.every((edge) => edge.evidence[0].revision === manifest.revision));
  assert.equal(
    detectRepositoryRelationships({ ...manifest, path: 'package.json', content: '{' }).relationships
      .length,
    0
  );
});

test('submodule detection resolves relative repositories and deduplicates evidence', () => {
  const input = {
    ...manifest,
    path: '.gitmodules',
    content:
      '[submodule "lib"]\n path = lib\n url = ../sibling.git\n[submodule "unsafe"]\n path = unsafe\n url = javascript:alert(1)',
  };
  const result = detectRepositoryRelationships(input);
  assert.equal(result.relationships.length, 1);
  assert.equal(result.relationships[0].target, 'example/sibling');
  assert.equal(mergeRelationshipCatalogs(result, result).relationships.length, 1);
  assert.equal(mergeRelationshipCatalogs(result, result).relationships[0].evidence.length, 1);
});

test('Android locks require the matching manifest identity, commit, and project revision', () => {
  const lock = {
    version: 1,
    owner: 'example',
    repo: 'source',
    manifestCommit: manifest.revision,
    projects: [
      {
        path: 'frameworks/base',
        url: 'https://android.googlesource.com/platform/frameworks/base',
        commit: 'b'.repeat(40),
      },
    ],
  };
  const detect = (value: unknown) =>
    detectRepositoryRelationships({
      ...manifest,
      path: 'example-android-lock.json',
      content: JSON.stringify(value),
    });
  assert.equal(detect(lock).relationships[0].kind, 'contains');
  assert.equal(detect({ ...lock, manifestCommit: 'other' }).relationships.length, 0);
  assert.equal(detect({ ...lock, owner: 'wrong' }).relationships.length, 0);
});

test('the graph includes only direct declared dependencies, regardless of navigation', () => {
  const initial = buildRepositoryExploration();
  assert.ok(
    CURATED_REPOS.every((config) =>
      initial.nodes.some((node) => node.id === `${config.owner}/${config.repo}`.toLowerCase())
    )
  );
  let visits = recordRepositoryVisit(
    [],
    createRepositoryVisit('apple-oss-distributions', 'xnu', '', '', '')
  );
  visits = recordRepositoryVisit(visits, createRepositoryVisit('LineageOS', 'android', '', '', ''));
  visits = recordRepositoryVisit(visits, createRepositoryVisit('unknown', 'project', '', '', ''));
  const explored = buildRepositoryExploration(visits);
  assert.deepEqual(explored.edges, initial.edges);
  assert.ok(explored.nodes.some((node) => node.id === 'unknown/project'));
  assert.ok(!explored.edges.some((edge) => [edge.source, edge.target].includes('unknown/project')));
  const touching = (a: string, b: string) =>
    initial.edges.some(
      (edge) => [edge.source, edge.target].includes(a) && [edge.source, edge.target].includes(b)
    );
  assert.equal(touching('apple-oss-distributions/xnu', 'lineageos/android'), false);
  assert.equal(touching('apple-oss-distributions/xnu', 'grapheneos/platform_manifest'), false);
  assert.equal(touching('mrcxlinux/srv03rtm-anika', 'bminor/glibc'), false);
  assert.equal(
    touching('arm-software/arm-trusted-firmware', 'trustedfirmware-m/trusted-firmware-m'),
    false
  );
  assert.equal(touching('bminor/glibc', 'torvalds/linux'), false);
  assert.equal(touching('lineageos/android', 'torvalds/linux'), false);
  assert.equal(touching('littlekernel/lk', 'torvalds/linux'), false);
  assert.equal(touching('ghostbsd/ghostbsd-src', 'freebsd/freebsd-src'), false);
  assert.equal(touching('python/cpython', 'bminor/glibc'), false);
  assert.equal(
    touching('zephyrproject-rtos/zephyr', 'trustedfirmware-m/trusted-firmware-m'),
    false
  );
  assert.equal(
    touching('zephyrproject-rtos/zephyr', 'zephyrproject-rtos/trusted-firmware-m'),
    true
  );
  assert.equal(touching('trustedfirmware-m/trusted-firmware-m', 'mcu-tools/mcuboot'), true);
  assert.deepEqual(initial.edges, detected.relationships);
  assert.ok(
    initial.edges.every(
      (edge) =>
        edge.origin === 'manifest' &&
        edge.evidence.every((item) => item.path && item.declaration && item.revision)
    )
  );
  assert.ok(initial.edges.every((edge) => edge.evidence.length > 0));
  const layout = layoutRepositoryExploration(initial.nodes, initial.edges);
  assert.equal(layout.edges.length, initial.edges.length);
  assert.ok(layout.nodes.every((node) => Number.isFinite(node.x) && Number.isFinite(node.y)));
});

test('generated catalog contains actual Android project and submodule edges with external navigation', () => {
  assert.ok(
    detected.relationships.some(
      (edge) =>
        edge.source === 'microsoft/typescript-go' &&
        edge.target === 'microsoft/typescript' &&
        edge.kind === 'submodule'
    )
  );
  const graph = buildRepositoryExploration();
  assert.ok(
    graph.nodes.some(
      (node) => node.external && node.url.startsWith('https://android.googlesource.com/')
    )
  );
  assert.deepEqual(mergeRelationshipCatalogs(detected), detected);
});

test('generation preserves pinned evidence without a corpus and is deterministic', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-relationships-'));
  try {
    fs.mkdirSync(path.join(root, 'src/curated'), { recursive: true });
    fs.cpSync('src/curated/android-locks', path.join(root, 'src/curated/android-locks'), {
      recursive: true,
    });
    const first = generateRepositoryRelationships(root);
    assert.deepEqual(first, detected);
    const output = path.join(root, 'src/curated/relationships/detected.ts');
    const before = fs.readFileSync(output, 'utf8');
    generateRepositoryRelationships(root);
    assert.equal(fs.readFileSync(output, 'utf8'), before);
    const config = CURATED_REPOS.find(
      (entry) => entry.owner === 'microsoft' && entry.repo === 'typescript-go'
    )!;
    fs.mkdirSync(path.join(root, 'repos', config.owner, config.repo, config.revision), {
      recursive: true,
    });
    const refreshed = generateRepositoryRelationships(root);
    assert.ok(!refreshed.relationships.some((edge) => edge.source === 'microsoft/typescript-go'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('West resolves declared remotes and pins without traversing imports or identifying mirrors as upstream', () => {
  const result = detectRepositoryRelationships({
    ...manifest,
    path: 'west.yml',
    content: `
manifest:
  defaults:
    remote: mirror
    revision: v1
  remotes:
    - name: mirror
      url-base: https://github.com/mirrors
  projects:
    - name: firmware
      repo-path: firmware-mirror
      revision: abc123
      import: true
      groups: [optional]
    - name: direct
      url: https://github.com/vendor/direct.git
    - name: unknown
      remote: missing
`,
  });
  assert.deepEqual(result.relationships.map((edge) => edge.target).sort(), [
    'mirrors/firmware-mirror',
    'vendor/direct',
  ]);
  const mirror = result.relationships.find((edge) => edge.target === 'mirrors/firmware-mirror')!;
  assert.equal(mirror.evidence[0].dependencyRevision, 'abc123');
  assert.equal(mirror.evidence[0].revision, manifest.revision);
  assert.match(mirror.evidence[0].declaration, /groups = optional/);
  assert.equal(
    detectRepositoryRelationships({ ...manifest, path: 'west.yml', content: 'manifest: [broken' })
      .relationships.length,
    0
  );
});

test('CMake parses fetch declarations, preserves version expressions, and ignores comments and unresolved repositories', () => {
  const result = detectRepositoryRelationships({
    ...manifest,
    path: 'lib/ext/firmware/CMakeLists.txt',
    content: `
# FetchContent_Declare(comment GIT_REPOSITORY https://github.com/no/comment.git)
set(HOMEPAGE https://github.com/no/homepage)
set(EXAMPLE "FetchContent_Declare(example GIT_REPOSITORY https://github.com/no/example.git)")
#[=[
FetchContent_Declare(comment2 GIT_REPOSITORY https://github.com/no/comment2.git)
]=]
fetch_remote_library(
  LIB_NAME firmware
  FETCH_CONTENT_ARGS
    GIT_REPOSITORY https://github.com/vendor/firmware.git
    GIT_TAG \${FIRMWARE_VERSION}
)
FetchContent_Declare(tool GIT_REPOSITORY "https://github.com/vendor/tool.git" GIT_TAG "v2.0")
ExternalProject_Add(unresolved GIT_REPOSITORY \${UNKNOWN_REMOTE} GIT_TAG main)
`,
  });
  assert.deepEqual(result.relationships.map((edge) => edge.target).sort(), [
    'vendor/firmware',
    'vendor/tool',
  ]);
  assert.equal(
    result.relationships.find((edge) => edge.target === 'vendor/firmware')!.evidence[0]
      .dependencyRevision,
    '${FIRMWARE_VERSION}'
  );
  assert.equal(
    result.relationships.find((edge) => edge.target === 'vendor/tool')!.evidence[0]
      .dependencyRevision,
    'v2.0'
  );
  assert.ok(
    result.relationships.every(
      (edge) => edge.evidence[0].path === 'lib/ext/firmware/CMakeLists.txt'
    )
  );
});

test('npm optional overrides are direct optional declarations and lockfiles do not create transitive edges', () => {
  const result = detectRepositoryRelationships({
    ...manifest,
    path: 'package.json',
    content: JSON.stringify({
      dependencies: { lib: 'github:old/lib' },
      optionalDependencies: { lib: 'github:new/lib#v2' },
    }),
  });
  assert.equal(result.relationships.length, 1);
  assert.equal(result.relationships[0].target, 'new/lib');
  assert.equal(result.relationships[0].kind, 'optional-dependency');
  assert.equal(result.relationships[0].evidence[0].dependencyRevision, 'v2');
  for (const path of ['README.md', 'package-lock.json']) {
    assert.equal(
      detectRepositoryRelationships({
        ...manifest,
        path,
        content: 'https://github.com/unrelated/transitive.git',
      }).relationships.length,
      0
    );
  }
  const catalog = {
    ...result,
    relationships: [
      { ...result.relationships[0], origin: 'reviewed' },
      { ...result.relationships[0], kind: 'derived-from' },
      {
        ...result.relationships[0],
        evidence: [{ url: manifest.evidenceUrl, description: 'unverified' }],
      },
    ],
  } as unknown as RelationshipCatalog;
  assert.equal(buildRepositoryExploration([], catalog).edges.length, 0);
  assert.equal(mergeRelationshipCatalogs(catalog).relationships.length, 0);
});
