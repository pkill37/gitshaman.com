import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { expect } from '@playwright/test';
import matter from 'gray-matter';
import { fetchRepositoryFile } from '../src/lib/github-api';
import { getCuratedRepo } from '../src/lib/curated-repos';
import {
  checkGuide,
  hasGuideCorpus,
  parseSections,
  resolveRepoPath,
  stripNavigationSuffix,
} from '../scripts/check-guide-refs';
import { DOCS_DIR, isGuideMarkdownFile, listGuideMarkdownFiles } from '../scripts/guide-docs';
import { generateGuideRegistrySource } from '../scripts/generate-guide-registry';
import { CORPUS_REPOS_DIR } from '../scripts/static-asset-paths';
import {
  parseSectionIds,
  validateChapterGraph,
  validateGuideMarkdown,
} from '../scripts/validate-guides';
import { getExternalRepoIconHtml, parseRepoNavigationTarget } from '../src/lib/markdown-navigation';
import { collectMarkdownRepoLinks } from '../src/lib/markdown-repo-links';
import { resolveCorpusPathFromKnownFiles } from '../src/lib/repo-static';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function extractInlineRefs(prose: string): string[] {
  return [...new Set(collectMarkdownRepoLinks(prose).map((link) => link.href))];
}

function normalizeInlineRef(ref: string): string {
  return stripNavigationSuffix(ref);
}

function resolveInlineRef(repoRoot: string, ref: string): string | null {
  const target = parseRepoNavigationTarget(ref);
  if (target?.owner && target.repo) {
    const curatedRepo = getCuratedRepo(target.owner, target.repo);
    if (!curatedRepo) return null;
    const targetRoot = path.join(
      CORPUS_REPOS_DIR,
      curatedRepo.owner,
      curatedRepo.repo,
      curatedRepo.revision
    );
    if (!hasGuideCorpus(targetRoot)) return target.path;
    return resolveRepoPath(targetRoot, target.path);
  }

  return resolveRepoPath(repoRoot, normalizeInlineRef(ref));
}

describe('guide reference linting', () => {
  test('parses curated cross-repo guide links', () => {
    expect(
      parseRepoNavigationTarget(
        'repo:apple-oss-distributions/xnu/osfmk/kern/task.c:task_create_internal'
      )
    ).toEqual({
      path: 'osfmk/kern/task.c',
      owner: 'apple-oss-distributions',
      repo: 'xnu',
      searchPattern: 'task_create_internal',
    });
    expect(parseRepoNavigationTarget('repo:not-curated/example/kernel.c')).toBeNull();
  });

  test('marks only cross-repository references with an external-link icon', () => {
    const localTarget = parseRepoNavigationTarget('kernel/sched/core.c');
    const externalTarget = parseRepoNavigationTarget(
      'repo:apple-oss-distributions/xnu/osfmk/kern/task.c'
    );

    expect(localTarget).not.toBeNull();
    expect(externalTarget).not.toBeNull();
    expect(getExternalRepoIconHtml(localTarget!)).toBe('');
    expect(getExternalRepoIconHtml(externalTarget!)).toContain('external-repo-reference-icon');
  });

  test('keeps the Linux, glibc, and CPython cross-learning links resolvable', () => {
    const expectedLinks = {
      'torvalds_linux.md': [
        'repo:bminor/glibc/sysdeps/unix/sysv/linux/read.c:__libc_read',
        'repo:bminor/glibc/csu/libc-start.c:__libc_start_main',
      ],
      'bminor_glibc.md': [
        'repo:python/cpython/Python/fileutils.c:_Py_read',
        'repo:torvalds/linux/fs/read_write.c:ksys_read',
        'repo:torvalds/linux/fs/read_write.c:ksys_write',
        'repo:torvalds/linux/mm/mmap.c:do_mmap',
      ],
      'python_cpython.md': [
        'repo:bminor/glibc/nptl/pthread_create.c:pthread_create',
        'repo:torvalds/linux/kernel/fork.c:kernel_clone',
        'repo:bminor/glibc/malloc/malloc.c:__libc_malloc',
        'repo:torvalds/linux/mm/mmap.c:do_mmap',
      ],
    } as const;

    for (const [guideFile, refs] of Object.entries(expectedLinks)) {
      const guide = fs.readFileSync(path.join(DOCS_DIR, guideFile), 'utf8');
      const guideData = matter(guide).data;
      const guideRoot = path.join(
        CORPUS_REPOS_DIR,
        String(guideData.owner),
        String(guideData.repo),
        String(guideData.revision)
      );

      for (const ref of refs) {
        expect(guide, `${guideFile} is missing ${ref}`).toContain(`](${ref})`);
        const target = parseRepoNavigationTarget(ref);
        expect(target).not.toBeNull();
        expect(target?.owner).toBe(ref.slice('repo:'.length).split('/')[0]);
        expect(target?.repo).toBe(ref.slice('repo:'.length).split('/')[1]);
        expect(resolveInlineRef(guideRoot, ref), `unresolved ${ref}`).not.toBeNull();
      }
    }
  });

  test('validates required guide document frontmatter', () => {
    const guide = `---
name: Incomplete Guide
description: Missing repo metadata
---

---
id: ch1
title: Chapter 1
---

Content.
`;

    expect(validateGuideMarkdown(guide).errors).toEqual(
      expect.arrayContaining([
        'missing doc frontmatter: owner',
        'missing doc frontmatter: repo',
        'missing or empty doc frontmatter: defaultOpenIds',
      ])
    );
  });

  test('validates section id, title, and defaultOpenIds coverage', () => {
    const guide = `---
owner: torvalds
repo: linux
defaultOpenIds:
  - missing
---

---
title: Missing ID
---

Content.

---
id: ch2
---

More content.
`;

    expect(validateGuideMarkdown(guide).errors).toEqual(
      expect.arrayContaining([
        'section missing id (title: "Missing ID")',
        'section missing title (id: "ch2")',
        'defaultOpenIds contains "missing" but no section has that id — chapter will never auto-open',
      ])
    );
  });

  test('validates chapter graph syntax and duplicates', () => {
    expect(validateChapterGraph('a.c -> b.c : calls\nbad edge\na.c -> b.c : repeats', 10)).toEqual(
      expect.arrayContaining([
        'line 11: invalid edge syntax (expected "source -> target : label"): bad edge',
        'line 12: duplicate edge: a.c -> b.c',
      ])
    );
    expect(validateChapterGraph('a.c -> a.c : loops', 20)).toEqual([
      'line 20: self-loop: a.c -> a.c',
    ]);

    const guide = `---
owner: torvalds
repo: linux
defaultOpenIds:
  - ch1
---

---
id: ch1
title: Chapter 1
---

\`\`\`chapter-graph
\`\`\`
`;

    expect(validateGuideMarkdown(guide).errors).toContain(
      'chapter-graph block at line 13: empty graph'
    );
  });

  test('section metadata parsing ignores prose and fenced code separators', () => {
    const guideContent = `
Intro text.

\`\`\`md
---
id: not-a-real-section
title: Inside Fence
---
\`\`\`

---
id: ch1
title: Chapter 1
---

Chapter prose.

---

Not section metadata.

---
id: ch2
title: Chapter 2
---

More prose.
`;

    expect(parseSectionIds(guideContent)).toEqual([
      { id: 'ch1', title: 'Chapter 1' },
      { id: 'ch2', title: 'Chapter 2' },
    ]);
  });

  test('all markdown guides satisfy the guide format validator', () => {
    const docFiles = listGuideMarkdownFiles();

    for (const fileName of docFiles) {
      const raw = fs.readFileSync(path.join(DOCS_DIR, fileName), 'utf8');
      const result = validateGuideMarkdown(raw);

      expect(result.errors, `${fileName} guide format errors`).toEqual([]);
      expect(result.sections.length, `${fileName} should contain sections`).toBeGreaterThan(0);
    }
  });

  test('all markdown guide frontmatter matches curated repository config', () => {
    const docFiles = listGuideMarkdownFiles();

    for (const fileName of docFiles) {
      const raw = fs.readFileSync(path.join(DOCS_DIR, fileName), 'utf8');
      const { data } = matter(raw);
      const owner = String(data.owner ?? '');
      const repo = String(data.repo ?? '');
      const curatedRepo = getCuratedRepo(owner, repo);

      expect(curatedRepo, `${fileName} references a curated repo`).not.toBeNull();
      expect(data.curatedRepoId, `${fileName} curatedRepoId`).toBe(curatedRepo?.id);
      expect(data.revision, `${fileName} revision`).toBe(curatedRepo?.revision);
      expect(data.guideId, `${fileName} guideId`).toBe(curatedRepo?.guideId);
    }
  });

  test('resolves bare file names against the downloaded corpus', () => {
    const repoRoot = makeTempDir('explorar-guide-lint-');
    try {
      const filePath = path.join(repoRoot, 'arch/arm64/kernel/entry.S');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'entry:\n\tret\n');

      expect(resolveRepoPath(repoRoot, 'entry.S')).toBe('arch/arm64/kernel/entry.S');
      expect(resolveCorpusPathFromKnownFiles('entry.S', ['arch/arm64/kernel/entry.S'])).toBe(
        'arch/arm64/kernel/entry.S'
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('resolves Android source links and aliases against the pinned snapshot', () => {
    const repoRoot = makeTempDir('explorar-guide-android-');
    try {
      const relative = 'android/snapshots/pinned/projects/build__make/tree/build/make/envsetup.sh';
      const source = path.join(repoRoot, relative);
      fs.mkdirSync(path.dirname(source), { recursive: true });
      fs.writeFileSync(source, 'function lunch() {}');
      fs.writeFileSync(
        path.join(repoRoot, 'android/workspace.json'),
        JSON.stringify({
          snapshot: 'pinned',
          projects: [{ path: 'build/make', id: 'build__make' }],
          aliases: [{ path: 'build/envsetup.sh', target: 'build/make/envsetup.sh' }],
        })
      );
      expect(resolveRepoPath(repoRoot, 'build/make/envsetup.sh')).toBe(relative);
      expect(resolveRepoPath(repoRoot, 'build/envsetup.sh:lunch')).toBe(relative);
      expect(resolveRepoPath(repoRoot, 'build/make/missing.sh')).toBeNull();
      fs.writeFileSync(path.join(repoRoot, 'default.xml'), '<manifest />');
      expect(resolveRepoPath(repoRoot, 'default.xml')).toBe('default.xml');
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('prefers arm64 when a bare file name is ambiguous', () => {
    expect(
      resolveCorpusPathFromKnownFiles('entry.S', [
        'arch/x86/entry/entry.S',
        'arch/arm64/kernel/entry.S',
      ])
    ).toBe('arch/arm64/kernel/entry.S');
  });

  test('fetchRepositoryFile resolves a bare file name through the corpus manifest', async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);

      if (url.includes('repo-manifest.json') || url.includes('.repo-manifest.json')) {
        return new Response(
          JSON.stringify({
            tree: [
              {
                name: 'arch',
                type: 'd',
                children: [
                  {
                    name: 'arm64',
                    type: 'd',
                    children: [
                      {
                        name: 'kernel',
                        type: 'd',
                        children: [{ name: 'entry.S', type: 'f' }],
                      },
                    ],
                  },
                  {
                    name: 'x86',
                    type: 'd',
                    children: [
                      {
                        name: 'entry',
                        type: 'd',
                        children: [{ name: 'entry.S', type: 'f' }],
                      },
                    ],
                  },
                ],
              },
            ],
          }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }
        );
      }

      if (url.endsWith('/arch/arm64/kernel/entry.S')) {
        return new Response('entry:\n\tret\n', { status: 200 });
      }

      if (url.endsWith('/entry.S')) {
        return new Response('missing', { status: 404 });
      }

      return new Response('missing', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await fetchRepositoryFile('torvalds', 'linux', 'v6.1', 'entry.S');
      expect(result.content).toContain('entry:');
      expect(calls.some((url) => url.endsWith('/entry.S'))).toBeTruthy();
      expect(calls.some((url) => url.endsWith('/arch/arm64/kernel/entry.S'))).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('fetchRepositoryFile does not fetch the manifest for an exact curated path', async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);

      if (url.endsWith('/arch/arm64/kernel/entry.S')) {
        return new Response('entry:\n\tret\n', { status: 200 });
      }

      if (url.includes('repo-manifest.json') || url.includes('.repo-manifest.json')) {
        throw new Error(`Unexpected manifest fetch: ${url}`);
      }

      return new Response('missing', { status: 404 });
    }) as typeof fetch;

    try {
      const result = await fetchRepositoryFile(
        'torvalds',
        'linux',
        'v6.1-exact-path',
        'arch/arm64/kernel/entry.S'
      );

      expect(result.content).toContain('entry:');
      expect(calls.some((url) => url.includes('repo-manifest.json'))).toBeFalsy();
      expect(calls.some((url) => url.includes('.repo-manifest.json'))).toBeFalsy();
      expect(calls.some((url) => url.endsWith('/arch/arm64/kernel/entry.S'))).toBeTruthy();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('fetchRepositoryFile does not probe directory-like paths', async () => {
    const originalFetch = globalThis.fetch;
    const calls: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response('unexpected network call', { status: 500 });
    }) as typeof fetch;

    try {
      await expect(
        fetchRepositoryFile('apple-oss-distributions', 'xnu', 'xnu-12377.1.9', 'bsd/')
      ).rejects.toMatchObject({
        status: 404,
      });
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('the Linux guide uses canonical source paths in prose', () => {
    const guidePath = path.join(process.cwd(), 'docs/torvalds_linux.md');
    const guide = fs.readFileSync(guidePath, 'utf8');
    const lines = guide.split('\n');
    const bareRefs = ['fork.c', 'signal.c', 'fair.c', 'core.c', 'rt.c', 'entry.S'];
    for (const ref of bareRefs) {
      const matchingLines = lines.filter((line) => line.includes(ref));
      expect(matchingLines.length).toBeGreaterThan(0);
      expect(matchingLines.every((line) => line.includes('/'))).toBeTruthy();
    }
    expect(guide).toContain('kernel/fork.c');
    expect(guide).toContain('kernel/signal.c');
    expect(guide).toContain('kernel/sched/fair.c');
    expect(guide).toContain('arch/arm64/kernel/entry.S');
  });

  test('the Linux guide distinguishes PID 0, PID 1, and kthreadd', () => {
    const guidePath = path.join(process.cwd(), 'docs/torvalds_linux.md');
    const guide = fs.readFileSync(guidePath, 'utf8');

    expect(guide).toContain('init_task');
    expect(guide).toContain('init_struct_pid');
    expect(guide).toContain('PID 0');
    expect(guide).toContain('PID 1');
    expect(guide).toContain('PID 2');
    expect(guide).toContain('kthreadd');
  });

  test('validates authored links while ignoring inline code examples', () => {
    const repoRoot = makeTempDir('explorar-guide-lint-');
    try {
      const existingFile = path.join(repoRoot, 'arch/arm64/kernel/entry.S');
      fs.mkdirSync(path.dirname(existingFile), { recursive: true });
      fs.writeFileSync(existingFile, 'entry:\n\tret\n');

      const guide = `---
id: linux-kernel-guide
title: Kernel Entry
fileRecommendations:
  source:
    - path: arch/arm64/kernel/entry.S
      description: Real corpus path for syscall entry.
---

The inline example \`missing_entry.S\` is code, not a repository link.
The markdown link [missing_entry.S](./missing_entry.S) should also be checked.
---`;

      const sections = parseSections(guide);
      const result = checkGuide(repoRoot, sections);

      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.stringContaining('missing_entry.S'),
          expect.stringContaining('(markdown link)'),
        ])
      );
      expect(result.errors).toHaveLength(1);
      expect(
        result.errors.some((error) => error.includes('arch/arm64/kernel/entry.S'))
      ).toBeFalsy();
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('resolves guide navigation suffixes against the underlying repo path', () => {
    const repoRoot = makeTempDir('explorar-guide-lint-');
    try {
      const filePath = path.join(repoRoot, 'fs/readdir.c');
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, 'SYSCALL_DEFINE3(getdents, unsigned int, fd,\n');

      expect(resolveRepoPath(repoRoot, 'fs/readdir.c:getdents')).toBe('fs/readdir.c');
      expect(resolveRepoPath(repoRoot, 'fs/readdir.c:271')).toBe('fs/readdir.c');
      expect(stripNavigationSuffix('fs/readdir.c:getdents')).toBe('fs/readdir.c');
      expect(stripNavigationSuffix('iokit/Kernel/IOService.cpp:IOService::start')).toBe(
        'iokit/Kernel/IOService.cpp'
      );
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
    }
  });

  test('guide corpus checks wait for prepared sources, including Android workspaces', (t) => {
    const root = makeTempDir('explorar-guide-corpus-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    expect(hasGuideCorpus(root)).toBeFalsy();
    const work = path.join(root, 'android/.work-unfinished');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'default.xml'), '<manifest />');
    expect(hasGuideCorpus(root)).toBeFalsy();

    fs.writeFileSync(path.join(root, 'repo-manifest.json'), JSON.stringify({ tree: [] }));
    expect(hasGuideCorpus(root)).toBeTruthy();
    const sections = parseSections('---\nid: chapter\ntitle: Chapter\n---\n[Missing](missing.c)');
    expect(checkGuide(root, sections).errors).toHaveLength(1);
  });

  test('Android guide references use only the published snapshot', (t) => {
    const root = makeTempDir('explorar-guide-android-');
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const sourcePath = 'frameworks/base/KeyguardPINView.java';
    const snapshot = 'android/snapshots/published';
    const manifestPath = `${snapshot}/manifest/default.xml`;
    const projectPath = `${snapshot}/projects/base/tree/${sourcePath}`;
    for (const [file, content] of [
      [manifestPath, '<manifest />'],
      [projectPath, 'void updatePinScrambling() {}'],
      ['android/.work-unfinished/default.xml', '<stale />'],
      ['android/.work-unfinished/missing.xml', '<unpublished />'],
    ]) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content);
    }
    fs.writeFileSync(
      path.join(root, 'android/workspace.json'),
      JSON.stringify({
        snapshot: 'published',
        aliases: [],
        projects: [{ id: 'base', path: 'frameworks/base' }],
      })
    );
    expect(resolveRepoPath(root, 'default.xml')).toBe(manifestPath);
    expect(resolveRepoPath(root, `${sourcePath}:updatePinScrambling`)).toBe(projectPath);
    expect(resolveRepoPath(root, 'missing.xml')).toBeNull();
    fs.unlinkSync(path.join(root, projectPath));
    expect(resolveRepoPath(root, sourcePath)).toBeNull();
  });

  test('all authored prose file links resolve to corpus files', (t) => {
    const docFiles = listGuideMarkdownFiles();
    let checkedDocs = 0;

    for (const fileName of docFiles) {
      const docPath = path.join(DOCS_DIR, fileName);
      const raw = fs.readFileSync(docPath, 'utf8');
      const { data } = matter(raw);
      const owner = String(data.owner ?? '');
      const repo = String(data.repo ?? '');
      const revision = String(data.revision ?? '');
      const repoRoot = path.join(CORPUS_REPOS_DIR, owner, repo, revision);

      if (!hasGuideCorpus(repoRoot)) {
        continue;
      }
      checkedDocs++;

      const sections = parseSections(raw);
      const inlineRefs = sections.flatMap((section) => extractInlineRefs(section.prose));

      for (const ref of inlineRefs) {
        const normalizedRef = normalizeInlineRef(ref);
        expect(
          resolveInlineRef(repoRoot, normalizedRef),
          `unresolved inline prose ref in ${fileName}: ${ref}`
        ).not.toBeNull();
      }
    }

    if (checkedDocs === 0) {
      t.skip(
        'No downloaded corpus roots found; run `npm run corpus:sync` to validate inline prose refs.'
      );
    }
  });

  test('authored symbol and line targets exist in their pinned source files', (t) => {
    let checkedTargets = 0;
    for (const fileName of listGuideMarkdownFiles()) {
      const raw = fs.readFileSync(path.join(DOCS_DIR, fileName), 'utf8');
      const { data } = matter(raw);
      for (const { href } of collectMarkdownRepoLinks(raw)) {
        const target = parseRepoNavigationTarget(href);
        if (!target || (!target.searchPattern && !target.scrollToLine)) continue;
        const repository =
          target.owner && target.repo ? getCuratedRepo(target.owner, target.repo) : data;
        if (!repository) continue;
        const root = path.join(
          CORPUS_REPOS_DIR,
          repository.owner,
          repository.repo,
          repository.revision
        );
        if (!hasGuideCorpus(root)) continue;
        const resolved = resolveRepoPath(root, target.path);
        expect(resolved, `${fileName}: ${href}`).not.toBeNull();
        const content = fs.readFileSync(path.join(root, resolved!), 'utf8');
        if (target.searchPattern) {
          expect(content, `${fileName}: missing symbol in ${href}`).toContain(target.searchPattern);
        }
        if (target.scrollToLine) {
          expect(target.scrollToLine, `${fileName}: line outside ${href}`).toBeLessThanOrEqual(
            content.split('\n').length
          );
        }
        checkedTargets++;
      }
    }
    if (!checkedTargets) t.skip('No downloaded corpus targets found.');
  });

  test('guide registry generation includes guides and excludes docs helpers', () => {
    const source = generateGuideRegistrySource(
      ['_helper.md', 'common.md', 'python_cpython.md', 'README.md'].filter(isGuideMarkdownFile)
    );

    expect(source).toContain('../../../docs/python_cpython.md?raw');
    expect(source).not.toContain('_helper.md?raw');
    expect(source).not.toContain('common.md?raw');
    expect(source).not.toContain('README.md?raw');
  });
});
