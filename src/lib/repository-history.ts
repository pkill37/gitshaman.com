import { getCuratedRepoPath } from './curated-repos';

export const LEGACY_REPOSITORY_HISTORY_KEY = 'gitshaman:repository-history:v1';
export const REPOSITORY_HISTORY_KEY = 'gitshaman:repository-history:v2';

export function repositoryIdentity(owner: string, repo: string): string {
  return `${owner}/${repo}`.toLowerCase();
}

export interface RepositoryVisit {
  id: string;
  owner: string;
  repo: string;
  href: string;
  file: string;
  branch: string;
}

/** History URLs are always rebuilt locally, including when loading stored data. */
export function createRepositoryVisit(
  owner: string,
  repo: string,
  file: string,
  branch: string,
  search: string
): RepositoryVisit {
  const params = new URLSearchParams(search);
  params.delete('github_path');
  if (file) {
    if (params.get('file') !== file) {
      params.delete('line');
      params.delete('search');
    }
    params.delete('dir');
    params.set('file', file);
  }
  if (branch) params.set('ref', branch);
  const query = params.toString();
  return {
    id: '',
    owner,
    repo,
    file,
    branch,
    href: `${getCuratedRepoPath(owner, repo)}${query ? `?${query}` : ''}`,
  };
}

export function readRepositoryHistory(raw: string | null): RepositoryVisit[] {
  try {
    const visits: unknown = JSON.parse(raw ?? '[]');
    if (!Array.isArray(visits)) return [];
    const valid = visits.filter((visit): visit is RepositoryVisit => {
      if (!visit || typeof visit !== 'object') return false;
      const entry = visit as RepositoryVisit;
      return (
        typeof entry.id === 'string' &&
        typeof entry.owner === 'string' &&
        /^[\w.-]+$/.test(entry.owner) &&
        !['.', '..'].includes(entry.owner) &&
        typeof entry.repo === 'string' &&
        /^[\w.-]+$/.test(entry.repo) &&
        !['.', '..'].includes(entry.repo) &&
        typeof entry.file === 'string' &&
        typeof entry.branch === 'string' &&
        typeof entry.href === 'string' &&
        entry.href.split('?')[0] === getCuratedRepoPath(entry.owner, entry.repo)
      );
    });
    return valid.reduce<RepositoryVisit[]>((history, entry) => {
      const visit = createRepositoryVisit(
        entry.owner,
        entry.repo,
        entry.file,
        entry.branch,
        entry.href.split('?')[1] ?? ''
      );
      return recordRepositoryVisit(history, visit);
    }, []);
  } catch {
    return [];
  }
}

/** A repository has one node; returning updates its saved workspace in place. */
export function recordRepositoryVisit(
  visits: RepositoryVisit[],
  visit: RepositoryVisit
): RepositoryVisit[] {
  const id = repositoryIdentity(visit.owner, visit.repo);
  const index = visits.findIndex((entry) => repositoryIdentity(entry.owner, entry.repo) === id);
  const next = { ...visit, id };
  if (index < 0) return [...visits, next];
  const existing = visits[index];
  if (existing.href === next.href && existing.file === next.file && existing.branch === next.branch)
    return visits;
  return visits.map((entry, position) => (position === index ? next : entry));
}
