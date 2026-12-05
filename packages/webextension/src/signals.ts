import { githubUrlToGitShamanUrl, parseGitHubUrl } from '../../../src/lib/github-url';

export const MAX_RESOURCES = 150;
export const MAX_SOURCE_LENGTH = 1_000_000;
const MAX_SIGNALS = 40;

export function repositoryTarget(input: string): string | null {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    // Keep supported ref/path parameters, but do not forward unrelated page parameters.
    for (const key of [...url.searchParams.keys()]) {
      if (!['ref', 'file', 'dir', 'line'].includes(key)) url.searchParams.delete(key);
    }
    return githubUrlToGitShamanUrl(url);
  } catch {
    return null;
  }
}

export function safeResourceUrl(input: string, base?: string): string | null {
  try {
    const url = new URL(input, base);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function isSourceResource(url: string): boolean {
  const safe = safeResourceUrl(url);
  return !!safe && /\.(?:[cm]?js|jsx|tsx?|css|map)$/i.test(new URL(safe).pathname);
}

export function analyzeSource(url: string, content: string, query = '') {
  const source = content.slice(0, MAX_SOURCE_LENGTH);
  const repositories = new Set<string>();
  // These are repository references, not proof that the page uses a dependency.
  for (const match of source.matchAll(
    /https:\/\/(?:www\.)?github\.com\/[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+/g
  )) {
    const candidate = match[0].replace(/[.]+$/, '').replace(/\.git$/, '');
    const target = parseGitHubUrl(candidate);
    if (target) repositories.add(`https://github.com/${target.owner}/${target.repo}`);
    if (repositories.size >= MAX_SIGNALS) break;
  }
  const maps = new Set<string>();
  for (const match of source.matchAll(/[#@]\s*sourceMappingURL\s*=\s*([^\s*]+)/g)) {
    const reference = match[1];
    if (reference.startsWith('data:')) maps.add('inline source map');
    else {
      const resolved = safeResourceUrl(reference, url);
      if (resolved) maps.add(resolved);
    }
    if (maps.size >= MAX_SIGNALS) break;
  }
  const matches: { line: number; preview: string }[] = [];
  const needle = query.trim().toLowerCase().slice(0, 200);
  if (needle) {
    let start = 0;
    let line = 1;
    while (start < source.length && matches.length < 20) {
      const newline = source.indexOf('\n', start);
      const end = newline < 0 ? source.length : newline;
      const text = source.slice(start, end);
      const index = text.toLowerCase().indexOf(needle);
      if (index >= 0) {
        matches.push({
          line,
          preview: text.slice(Math.max(0, index - 80), index + needle.length + 160),
        });
      }
      start = end + 1;
      line++;
    }
  }
  return {
    url: safeResourceUrl(url),
    truncated: content.length > MAX_SOURCE_LENGTH,
    repositories: [...repositories],
    sourceMaps: [...maps],
    matches,
  };
}
