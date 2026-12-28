export const SITE_NAME = 'gitshaman.com';
const SITE_URL = 'https://gitshaman.com';
export const SOURCE_REPOSITORY_URL = 'https://github.com/pkill37/gitshaman.com';
export const DISCORD_URL = 'https://discord.gg/fuXYz44tSs';

export function getSiteUrl(): string {
  return process.env.NEXT_PUBLIC_SITE_URL?.trim() || SITE_URL;
}

const compactCount = new Intl.NumberFormat('en', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

/** Render a count the way GitHub and Discord do in their badges (999, 1.2K, 15K). */
export function formatCompactCount(count: number): string {
  return compactCount.format(count);
}

interface SourceRepositoryIdentity {
  owner: string;
  repo: string;
}

/** Derive owner/repo from the public source URL rather than duplicating them here. */
export function parseSourceRepositoryIdentity(): SourceRepositoryIdentity | null {
  const match = SOURCE_REPOSITORY_URL.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/?$/);
  return match ? { owner: match[1], repo: match[2] } : null;
}

/** Derive the invite code from the public invite URL rather than duplicating it here. */
export function parseDiscordInviteCode(): string | null {
  const match = DISCORD_URL.match(/^https:\/\/discord\.gg\/([A-Za-z0-9]+)\/?$/);
  return match ? match[1] : null;
}

async function fetchBuildTimeJson<T>(
  url: string,
  headers: Record<string, string>
): Promise<T | null> {
  // The site is statically exported, so these snapshots are taken while building.
  // Any failure (offline build, API rate limit) must not break the build: callers
  // render the header buttons without a count instead.
  try {
    const response = await fetch(url, {
      headers: { 'User-Agent': SITE_NAME, ...headers },
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

function toNonNegativeCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Stargazer count for the project's own repository, or null when unavailable. */
export async function getSourceRepositoryStars(): Promise<number | null> {
  const identity = parseSourceRepositoryIdentity();
  if (!identity) return null;

  const data = await fetchBuildTimeJson<{ stargazers_count?: unknown }>(
    `https://api.github.com/repos/${identity.owner}/${identity.repo}`,
    { Accept: 'application/vnd.github.v3+json' }
  );
  return toNonNegativeCount(data?.stargazers_count);
}

/** Total member count of the project's Discord server, or null when unavailable. */
export async function getDiscordServerMemberCount(): Promise<number | null> {
  const inviteCode = parseDiscordInviteCode();
  if (!inviteCode) return null;

  const data = await fetchBuildTimeJson<{ approximate_member_count?: unknown }>(
    `https://discord.com/api/v10/invites/${inviteCode}?with_counts=true`,
    { Accept: 'application/json' }
  );
  return toNonNegativeCount(data?.approximate_member_count);
}
