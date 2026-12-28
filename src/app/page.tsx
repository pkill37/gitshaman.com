import { Suspense } from 'react';
import Link from 'next/link';
import HomeRoute from './HomeRoute';
import {
  CURATED_REPOS,
  getCuratedRepoAvatarUrl,
  getCuratedRepoPath,
  type CuratedRepoConfig,
} from '@/lib/curated-repos';
import { SITE_NAME, SOURCE_REPOSITORY_URL } from '@/lib/site';

const DISCORD_URL = 'https://discord.gg/fuXYz44tSs';

const CURATED_REPO_CATEGORIES = [
  {
    id: 'os-kernels',
    title: 'OS kernels',
    slugs: [
      'linux-kernel',
      'xnu-kernel',
      'freebsd-kernel',
      'ghostbsd-kernel',
      'nextbsd-kernel',
      'nt5.1-kernel',
      'sel4-microkernel',
      'reactos',
      'freertos-kernel',
      'zephyr-rtos',
    ],
  },
  {
    id: 'aosp',
    title: 'Android',
    slugs: ['aosp-android', 'lineageos-android', 'grapheneos-platform-manifest'],
  },
  {
    id: 'firmware',
    title: 'Firmware',
    slugs: ['little-kernel', 'trusted-firmware-a', 'trusted-firmware-m'],
  },
  {
    id: 'languages',
    title: 'Languages & compilers',
    slugs: [
      'cpython',
      'go-language',
      'typescript-compiler',
      'gnu-c-library',
      'llvm-project',
      'gcc-compiler',
    ],
  },
] as const;

function CuratedRepositoryCard({ repo }: { repo: CuratedRepoConfig }) {
  const content = (
    <>
      <span className="flex items-center gap-3">
        <span className="shaman-repository-card-avatar" aria-hidden="true">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={getCuratedRepoAvatarUrl(repo)}
            alt=""
            width={48}
            height={48}
            loading="lazy"
            decoding="async"
          />
        </span>
        <span className="min-w-0">
          <span className="block text-base font-semibold text-[#f8f3e7]">{repo.displayName}</span>
          <span className="mt-1 block break-all text-xs text-gray-400">
            {repo.owner}/{repo.repo}
          </span>
          <span className="mt-1 block break-all font-mono text-xs text-[#efc66f]">
            Guide version: {repo.ref}
          </span>
        </span>
      </span>
      <span className="mt-3 block text-sm leading-6 text-gray-300">{repo.description}</span>
    </>
  );
  return (
    <Link
      href={getCuratedRepoPath(repo.owner, repo.repo)}
      prefetch={false}
      className="shaman-repository-card shaman-explainer-card rounded-xl p-4"
    >
      {content}
    </Link>
  );
}

function LandingPage() {
  const reposBySlug = new Map(CURATED_REPOS.map((repo) => [repo.slug, repo]));
  const repoCategories = CURATED_REPO_CATEGORIES.map((category) => ({
    ...category,
    repos: category.slugs.flatMap((slug) => {
      const repo = reposBySlug.get(slug);
      return repo?.guideId && !repo.dimmed ? [repo] : [];
    }),
  })).filter((category) => category.repos.length > 0);

  return (
    <div className="shaman-landing code-background relative flex min-h-screen flex-col text-gray-100">
      <header className="shaman-brandbar shaman-brandbar--landing relative z-10">
        <Link className="shaman-wordmark" href="/" aria-label={`${SITE_NAME} home`}>
          git<span className="shaman-wordmark-sha">sha</span>man
          <span className="shaman-wordmark-domain">.com</span>
        </Link>
        <div className="shaman-brandbar-context">
          <a
            href={DISCORD_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="shaman-header-link"
          >
            Discord
          </a>
          <a
            href={SOURCE_REPOSITORY_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="shaman-header-link"
          >
            <span aria-hidden="true">☆&nbsp;</span> Star on GitHub
          </a>
        </div>
      </header>

      <main className="shaman-landing-main relative z-10 flex flex-1 flex-col items-center px-4 pt-8 pb-10 sm:pt-10">
        <h1 className="sr-only">Curated repository guides</h1>
        <div className="mx-auto w-full max-w-5xl">
          <div className="space-y-8">
            {repoCategories.map((category) => (
              <section
                key={category.id}
                id={category.id}
                aria-labelledby={`repo-category-${category.id}`}
                className="scroll-mt-6"
              >
                <h2
                  id={`repo-category-${category.id}`}
                  className="mb-3 text-sm font-semibold uppercase tracking-[0.14em] text-[#efc66f]"
                >
                  {category.title}
                </h2>
                <div className="shaman-curated-repo-grid grid gap-3">
                  {category.repos.map((repo) => (
                    <CuratedRepositoryCard key={repo.id} repo={repo} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      </main>
    </div>
  );
}

export default function Home() {
  const landing = <LandingPage />;
  return (
    <Suspense fallback={landing}>
      <HomeRoute landing={landing} />
    </Suspense>
  );
}
