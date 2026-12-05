import { describe, test } from 'node:test';
import { expect } from '@playwright/test';

import {
  buildCuratedRepoUrlForSource,
  getDefaultCuratedRepoSourceMode,
} from '@/lib/curated-content-url';
import {
  buildCodeIndexBrowserCacheKey,
  getTreeStructureFromStatic,
  readFileFromStatic,
  resolveCuratedRepoSourceMode,
} from '@/lib/repo-static';
import { fetchRepositoryFile } from '@/lib/github-api';
import { getCuratedRepo } from '@/lib/curated-repos';

const OWNER = 'littlekernel';
const REPO = 'lk';
const BRANCH = 'source-routing-test';
const R2_BASE_URL = 'https://r2.example.test';

async function withR2BaseUrl<T>(run: () => T | Promise<T>): Promise<T> {
  const previousPublicBaseUrl = process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL;
  const previousLegacyBaseUrl = process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;
  process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL = R2_BASE_URL;
  delete process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;

  try {
    return await run();
  } finally {
    if (previousPublicBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL = previousPublicBaseUrl;
    }

    if (previousLegacyBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL = previousLegacyBaseUrl;
    }
  }
}

async function withoutR2BaseUrl<T>(run: () => T | Promise<T>): Promise<T> {
  const previousPublicBaseUrl = process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL;
  const previousLegacyBaseUrl = process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;
  delete process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL;
  delete process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;

  try {
    return await run();
  } finally {
    if (previousPublicBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_R2_PUBLIC_BASE_URL = previousPublicBaseUrl;
    }

    if (previousLegacyBaseUrl === undefined) {
      delete process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL;
    } else {
      process.env.NEXT_PUBLIC_CURATED_CONTENT_BASE_URL = previousLegacyBaseUrl;
    }
  }
}

async function withNodeEnv<T>(
  nodeEnv: 'development' | 'production' | 'test',
  run: () => T | Promise<T>
): Promise<T> {
  const previousNodeEnv = process.env.NODE_ENV;
  Reflect.set(process.env, 'NODE_ENV', nodeEnv);

  try {
    return await run();
  } finally {
    if (previousNodeEnv === undefined) {
      Reflect.deleteProperty(process.env, 'NODE_ENV');
    } else {
      Reflect.set(process.env, 'NODE_ENV', previousNodeEnv);
    }
  }
}

async function withMockedFetch<T>(
  handler: (url: string) => Response | Promise<Response>,
  run: (calls: string[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    calls.push(url);
    return handler(url);
  }) as typeof fetch;

  try {
    return await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

describe('curated repo source routing', () => {
  test('builds local staged and R2 URLs from the selected source mode', () => {
    return withR2BaseUrl(() => {
      expect(
        buildCuratedRepoUrlForSource(OWNER, REPO, BRANCH, 'top/main.c', 'local-filesystem')
      ).toBe(`/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`);

      expect(buildCuratedRepoUrlForSource(OWNER, REPO, BRANCH, 'top/main.c', 'r2-bucket')).toBe(
        `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`
      );
    });
  });

  test('prefers configured R2 and otherwise selects local in every environment', async () => {
    for (const environment of ['development', 'production', 'test'] as const) {
      await withNodeEnv(environment, async () => {
        await withR2BaseUrl(() => expect(getDefaultCuratedRepoSourceMode()).toBe('r2-bucket'));
        await withoutR2BaseUrl(() =>
          expect(getDefaultCuratedRepoSourceMode()).toBe('local-filesystem')
        );
      });
    }
  });

  test('selects available R2 manifests without probing local storage', async () => {
    await withR2BaseUrl(() =>
      withMockedFetch(
        () => Response.json({ tree: [] }),
        async (calls) => {
          expect(await resolveCuratedRepoSourceMode(OWNER, REPO, `${BRANCH}-auto-remote`)).toBe(
            'r2-bucket'
          );
          expect(calls.length).toBe(1);
          expect(calls[0]).toContain(R2_BASE_URL);
        }
      )
    );
  });

  test('falls back to local when R2 is missing, unreachable, or invalid', async () => {
    for (const failure of ['missing', 'network', 'invalid']) {
      await withR2BaseUrl(() =>
        withMockedFetch(
          () => {
            if (failure === 'network') throw new TypeError('Network unavailable');
            return failure === 'missing'
              ? new Response(null, { status: 404 })
              : Response.json({ invalid: true });
          },
          async () =>
            expect(
              await resolveCuratedRepoSourceMode(OWNER, REPO, `${BRANCH}-auto-${failure}`)
            ).toBe('local-filesystem')
        )
      );
    }
  });

  test('keeps hosted Android manifests usable before platform snapshots are published', async () => {
    const config = getCuratedRepo('LineageOS', 'android')!;
    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) =>
          url.endsWith('/android/workspace.json')
            ? new Response(null, { status: 404 })
            : Response.json({ tree: [] }),
        async () =>
          expect(
            await resolveCuratedRepoSourceMode(config.owner, config.repo, config.revision)
          ).toBe('r2-bucket')
      )
    );
  });

  test('prefers a complete local Android workspace over a hosted manifest-only repository', async () => {
    const config = getCuratedRepo('GrapheneOS', 'platform_manifest')!;
    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          if (url.endsWith('/android/workspace.json'))
            return url.startsWith(R2_BASE_URL)
              ? new Response(null, { status: 404 })
              : Response.json({
                  version: 1,
                  owner: config.owner,
                  repo: config.repo,
                  manifestCommit: config.revision,
                  snapshot: 'b'.repeat(64),
                  projects: [],
                  aliases: [],
                  manifestTree: [],
                });
          return Response.json({ tree: [] });
        },
        async () =>
          expect(
            await resolveCuratedRepoSourceMode(config.owner, config.repo, config.revision)
          ).toBe('local-filesystem')
      )
    );
  });

  test('uses local without network requests when R2 is not configured', async () => {
    await withoutR2BaseUrl(() =>
      withMockedFetch(
        () => {
          throw new Error('Must not fetch');
        },
        async (calls) => {
          expect(await resolveCuratedRepoSourceMode(OWNER, REPO, BRANCH)).toBe('local-filesystem');
          expect(calls).toEqual([]);
        }
      )
    );
  });

  test('reads file content only from the selected local staged source', async () => {
    await withMockedFetch(
      (url) => {
        if (url === `/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`) {
          return new Response('local staged content', { status: 200 });
        }
        return new Response('wrong source', { status: 500 });
      },
      async (calls) => {
        const result = await readFileFromStatic(OWNER, REPO, BRANCH, 'top/main.c', {
          sourceMode: 'local-filesystem',
        });

        expect(result.content).toBe('local staged content');
        expect(result.debugInfo?.source).toBe('local-filesystem');
        expect(calls).toEqual([`/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`]);
      }
    );
  });

  test('fetches repository files from an explicit local source even when R2 is configured', async () => {
    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          if (url === `/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`) {
            return new Response('local explicit content', { status: 200 });
          }
          return new Response('wrong source', { status: 500 });
        },
        async (calls) => {
          const result = await fetchRepositoryFile(OWNER, REPO, BRANCH, 'top/main.c', {
            sourceMode: 'local-filesystem',
          });

          expect(result.content).toBe('local explicit content');
          expect(result.debugInfo?.source).toBe('local-filesystem');
          expect(calls).toEqual([`/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`]);
        }
      )
    );
  });

  test('skips static corpus probes for arbitrary GitHub repositories', async () => {
    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          if (
            url === 'https://raw.githubusercontent.com/s0xDk/ghostty-blackhole/main/blackhole.glsl'
          ) {
            return new Response('runtime repo content', { status: 200 });
          }
          return new Response('unexpected source', { status: 500 });
        },
        async (calls) => {
          const result = await fetchRepositoryFile(
            's0xDk',
            'ghostty-blackhole',
            'main',
            'blackhole.glsl',
            {
              sourceMode: 'local-filesystem',
            }
          );

          expect(result.content).toBe('runtime repo content');
          expect(result.debugInfo?.source).toBe('github-api');
          expect(calls).toEqual([
            'https://raw.githubusercontent.com/s0xDk/ghostty-blackhole/main/blackhole.glsl',
          ]);
        }
      )
    );
  });

  test('reads file content only from the selected R2 bucket source', async () => {
    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          if (url === `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`) {
            return new Response('r2 content', { status: 200 });
          }
          return new Response('wrong source', { status: 500 });
        },
        async (calls) => {
          const result = await readFileFromStatic(OWNER, REPO, BRANCH, 'top/main.c', {
            sourceMode: 'r2-bucket',
          });

          expect(result.content).toBe('r2 content');
          expect(result.debugInfo?.source).toBe('r2-bucket');
          expect(calls).toEqual([`${R2_BASE_URL}/repos/${OWNER}/${REPO}/${BRANCH}/top/main.c`]);
        }
      )
    );
  });

  test('does not emit console errors when an R2 file fetch fails', async () => {
    const originalConsoleError = console.error;
    const consoleErrors: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args);
    };

    try {
      await withR2BaseUrl(() =>
        withMockedFetch(
          () => {
            throw new TypeError('Failed to fetch');
          },
          async () => {
            await expect(
              fetchRepositoryFile(OWNER, REPO, BRANCH, 'top/main.c', {
                sourceMode: 'r2-bucket',
              })
            ).rejects.toThrow(`Failed to load "top/main.c" from r2-bucket`);
          }
        )
      );

      expect(consoleErrors).toEqual([]);
    } finally {
      console.error = originalConsoleError;
    }
  });

  test('keeps manifest cache entries separated by source mode', async () => {
    const branch = `${BRANCH}-manifest-cache`;

    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          const fileName = url.startsWith(R2_BASE_URL) ? 'r2.c' : 'local.c';
          return new Response(
            JSON.stringify({
              tree: [{ name: fileName, type: 'f' }],
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            }
          );
        },
        async (calls) => {
          const localTree = await getTreeStructureFromStatic(OWNER, REPO, branch, {
            sourceMode: 'local-filesystem',
          });
          const r2Tree = await getTreeStructureFromStatic(OWNER, REPO, branch, {
            sourceMode: 'r2-bucket',
          });

          expect(localTree?.[0]?.path).toBe('local.c');
          expect(r2Tree?.[0]?.path).toBe('r2.c');
          expect(calls).toEqual([
            `/repos/${OWNER}/${REPO}/${branch}/repo-manifest.json`,
            `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${branch}/repo-manifest.json`,
          ]);
        }
      )
    );
  });

  test('falls back from repo-manifest.json to .repo-manifest.json in local mode', async () => {
    const branch = `${BRANCH}-local-manifest-fallback`;

    await withMockedFetch(
      (url) => {
        if (url.endsWith('/repo-manifest.json')) {
          return new Response('not found', { status: 404 });
        }
        if (url.endsWith('/.repo-manifest.json')) {
          return new Response(JSON.stringify({ tree: [{ name: 'legacy-local.c', type: 'f' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        return new Response('wrong source', { status: 500 });
      },
      async (calls) => {
        const tree = await getTreeStructureFromStatic(OWNER, REPO, branch, {
          sourceMode: 'local-filesystem',
        });

        expect(tree?.[0]?.path).toBe('legacy-local.c');
        expect(calls).toEqual([
          `/repos/${OWNER}/${REPO}/${branch}/repo-manifest.json`,
          `/repos/${OWNER}/${REPO}/${branch}/.repo-manifest.json`,
        ]);
      }
    );
  });

  test('falls back from repo-manifest.json to .repo-manifest.json in R2 mode', async () => {
    const branch = `${BRANCH}-r2-manifest-fallback`;

    await withR2BaseUrl(() =>
      withMockedFetch(
        (url) => {
          if (url.endsWith('/repo-manifest.json')) {
            return new Response('not found', { status: 404 });
          }
          if (url.endsWith('/.repo-manifest.json')) {
            return new Response(JSON.stringify({ tree: [{ name: 'legacy-r2.c', type: 'f' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            });
          }
          return new Response('wrong source', { status: 500 });
        },
        async (calls) => {
          const tree = await getTreeStructureFromStatic(OWNER, REPO, branch, {
            sourceMode: 'r2-bucket',
          });

          expect(tree?.[0]?.path).toBe('legacy-r2.c');
          expect(calls).toEqual([
            `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${branch}/repo-manifest.json`,
            `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${branch}/.repo-manifest.json`,
          ]);
        }
      )
    );
  });

  test('uses valid browser Cache API keys for source-scoped code indexes', () => {
    return withR2BaseUrl(() => {
      const localCacheKey = buildCodeIndexBrowserCacheKey(
        OWNER,
        REPO,
        BRANCH,
        'local-filesystem',
        'http://localhost:8000'
      );
      const r2CacheKey = buildCodeIndexBrowserCacheKey(
        OWNER,
        REPO,
        BRANCH,
        'r2-bucket',
        'http://localhost:8000'
      );

      expect(new URL(localCacheKey).protocol).toBe('http:');
      expect(new URL(r2CacheKey).protocol).toBe('https:');
      expect(localCacheKey).toBe(
        `http://localhost:8000/repos/${OWNER}/${REPO}/${BRANCH}/code-index.sqlite?__explorar_source=local-filesystem`
      );
      expect(r2CacheKey).toBe(
        `${R2_BASE_URL}/repos/${OWNER}/${REPO}/${BRANCH}/code-index.sqlite?__explorar_source=r2-bucket`
      );
    });
  });
});
