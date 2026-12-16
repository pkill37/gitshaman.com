import { Suspense } from 'react';
import Link from 'next/link';
import CuratedRepositoryPortalLink from './CuratedRepositoryPortalLink';
import HeroInputSection from './HeroInputSection';
import HomeRoute from './HomeRoute';
import {
  CURATED_REPOS,
  getCuratedRepoAvatarUrl,
  getCuratedRepoPath,
  type CuratedRepoConfig,
} from '@/lib/curated-repos';
import { SITE_NAME } from '@/lib/site';

const DISCORD_URL = 'https://discord.gg/fuXYz44tSs';

const FAQS = [
  {
    question: 'What is GitShaman?',
    answer:
      'GitShaman is a source code explorer for navigating GitHub repositories and learning how projects fit together.',
  },
  {
    question: 'How do I open a repository?',
    answer:
      'Paste a public GitHub repository, directory, or file URL into the field above, or choose one of the curated projects.',
  },
  {
    question: 'What are curated guides?',
    answer:
      'Curated guides walk through a specific version of a project, with chapters and source file recommendations to help you follow its architecture.',
  },
  {
    question: 'Does every repository have a guide?',
    answer:
      'Guides are available for the curated projects listed above. You can also explore other public GitHub repositories without a curated guide.',
  },
] as const;

const CURATED_REPO_CATEGORIES = [
  {
    id: 'os-kernels',
    title: 'OS kernels',
    slugs: [
      'linux-kernel',
      'xnu-kernel',
      'nt5.1-kernel',
      'freebsd-kernel',
      'ghostbsd-kernel',
      'nextbsd-kernel',
      'sel4-microkernel',
      'reactos',
      'freertos-kernel',
      'zephyr-rtos',
    ],
  },
  {
    id: 'aosp',
    title: 'AOSP',
    slugs: ['aosp-android', 'lineageos-android', 'grapheneos-platform-manifest'],
  },
  {
    id: 'firmware',
    title: 'Firmware',
    slugs: ['little-kernel', 'trusted-firmware-a', 'trusted-firmware-m', 'soc-bootroms'],
  },
  {
    id: 'languages',
    title: 'Languages',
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
          <span className="mt-1 block text-xs text-gray-400">
            {repo.owner}/{repo.repo}
          </span>
        </span>
      </span>
      <span className="mt-4 block text-sm leading-6 text-gray-300">{repo.description}</span>
    </>
  );
  const className = `shaman-repository-card shaman-explainer-card rounded-xl p-5 ${repo.dimmed ? 'opacity-35 grayscale' : ''}`;

  return repo.dimmed ? (
    <span className={className} aria-label={`${repo.displayName} is currently unavailable`}>
      {content}
    </span>
  ) : (
    <CuratedRepositoryPortalLink
      href={getCuratedRepoPath(repo.owner, repo.repo)}
      githubUrl={`https://github.com/${repo.owner}/${repo.repo}`}
      className={className}
    >
      {content}
    </CuratedRepositoryPortalLink>
  );
}

function LandingPage() {
  const reposBySlug = new Map(CURATED_REPOS.map((repo) => [repo.slug, repo]));
  const repoCategories = CURATED_REPO_CATEGORIES.map((category) => ({
    ...category,
    repos: category.slugs.flatMap((slug) => {
      const repo = reposBySlug.get(slug);
      return repo ? [repo] : [];
    }),
  })).filter((category) => category.repos.length > 0);

  return (
    <div className="shaman-landing code-background relative flex min-h-screen flex-col text-gray-100">
      <div className="circuit-traces" aria-hidden="true">
        <div className="circuit-trace" />
        <div className="circuit-trace" />
        <div className="circuit-trace" />
        <div className="circuit-trace" />
      </div>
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
        </div>
      </header>

      <main className="shaman-landing-main relative z-10 flex flex-1 flex-col items-center px-4 pt-8 pb-10 sm:pt-10">
        <div className="mx-auto w-full max-w-5xl">
          <section className="shaman-url-panel mx-auto mb-14 max-w-5xl rounded-xl p-6 text-center sm:p-8">
            <HeroInputSection>
              <div className="shaman-hero-portals mt-6 text-left">
                <div className="mb-3 text-center text-xs uppercase tracking-[0.16em]">
                  <span className="shaman-panel-label">
                    Curated guides for essential FOSS projects
                  </span>
                </div>
                <div className="space-y-8">
                  {repoCategories.map((category) => (
                    <section key={category.id} aria-labelledby={`repo-category-${category.id}`}>
                      <h2
                        id={`repo-category-${category.id}`}
                        className="mb-3 text-sm font-semibold uppercase tracking-[0.14em] text-[#efc66f]"
                      >
                        {category.title}
                      </h2>
                      <div className="shaman-curated-repo-grid grid gap-4">
                        {category.repos.map((repo) => (
                          <CuratedRepositoryCard key={`${repo.owner}/${repo.repo}`} repo={repo} />
                        ))}
                      </div>
                    </section>
                  ))}
                </div>
              </div>
            </HeroInputSection>
          </section>
          <section aria-labelledby="faq-heading" className="mx-auto mb-10 max-w-5xl text-left">
            <h2
              id="faq-heading"
              className="mb-4 text-sm font-semibold uppercase tracking-[0.14em] text-[#efc66f]"
            >
              Frequently asked questions
            </h2>
            <div className="space-y-3">
              {FAQS.map(({ question, answer }) => (
                <details key={question} className="shaman-explainer-card rounded-xl p-5">
                  <summary className="cursor-pointer font-semibold text-[#f8f3e7]">
                    {question}
                  </summary>
                  <p className="mt-3 text-sm leading-6 text-gray-300">{answer}</p>
                </details>
              ))}
            </div>
          </section>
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
