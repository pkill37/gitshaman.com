import { CURATED_REPOS, getCuratedRepoPath } from './curated-repos';
import detected from '../curated/relationships/detected';
import { isDirectDependency, type RelationshipCatalog } from './repository-relationship-types';
import type { RepositoryVisit } from './repository-history';

export interface ExplorationNode {
  id: string;
  name: string;
  url: string;
  owner?: string;
  repo?: string;
  visit?: RepositoryVisit;
  external: boolean;
}
export function buildRepositoryExploration(
  visits: RepositoryVisit[] = [],
  catalog: RelationshipCatalog = detected
) {
  const nodes = new Map<string, ExplorationNode>();
  for (const repository of catalog.repositories)
    nodes.set(repository.id, { ...repository, external: true });
  for (const config of CURATED_REPOS) {
    const id = `${config.owner}/${config.repo}`.toLowerCase();
    nodes.set(id, {
      id,
      name: config.displayName,
      owner: config.owner,
      repo: config.repo,
      url: getCuratedRepoPath(config.owner, config.repo),
      external: false,
    });
  }
  for (const visit of visits) {
    const id = `${visit.owner}/${visit.repo}`.toLowerCase();
    const existing = nodes.get(id);
    nodes.set(id, {
      id,
      name: existing?.name ?? visit.repo,
      owner: visit.owner,
      repo: visit.repo,
      external: false,
      ...existing,
      url: visit.href,
      visit,
    });
  }
  return {
    nodes: [...nodes.values()].sort((a, b) => a.id.localeCompare(b.id)),
    edges: catalog.relationships.filter(
      (edge) => isDirectDependency(edge) && nodes.has(edge.source) && nodes.has(edge.target)
    ),
  };
}
