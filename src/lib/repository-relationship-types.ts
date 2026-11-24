/** Repository identity is independent of revision; evidence records the actual input revision. */
export interface RelationshipRepository {
  id: string;
  url: string;
  name: string;
}
export interface RelationshipEvidence {
  url: string;
  description: string;
  revision: string;
  path: string;
  declaration: string;
  dependencyRevision?: string;
}
export interface RepositoryRelationship {
  source: string;
  target: string;
  kind: 'contains' | 'submodule' | 'dependency' | 'dev-dependency' | 'optional-dependency';
  label: string;
  context: string;
  origin: 'manifest';
  evidence: RelationshipEvidence[];
}
export interface RelationshipCatalog {
  repositories: RelationshipRepository[];
  relationships: RepositoryRelationship[];
}

/** Reject cached or injected authored relationships as well as missing declaration evidence. */
export function isDirectDependency(edge: RepositoryRelationship): boolean {
  return (
    edge.origin === 'manifest' &&
    ['contains', 'submodule', 'dependency', 'dev-dependency', 'optional-dependency'].includes(
      edge.kind
    ) &&
    edge.evidence.length > 0 &&
    edge.evidence.every(
      (item) =>
        typeof item.path === 'string' &&
        item.path.length > 0 &&
        typeof item.declaration === 'string' &&
        item.declaration.length > 0 &&
        typeof item.revision === 'string' &&
        item.revision.length > 0
    )
  );
}

/** Only explicit repository URLs are identities, never package names or README mentions. */
export function normalizeRepositoryUrl(
  input: string,
  parent?: string
): RelationshipRepository | null {
  let value = input
    .trim()
    .replace(/^git\+/, '')
    .replace(/^git@([^:]+):/, 'https://$1/');
  if (/^(github|gitlab|bitbucket):/.test(value)) {
    value = value.replace(
      /^(github|gitlab|bitbucket):/,
      (_, host: string) => `https://${host}.${host === 'bitbucket' ? 'org' : 'com'}/`
    );
  }
  if (value.startsWith('../') && parent)
    value = new URL(value, `${parent.replace(/\/$/, '')}/`).href;
  try {
    const url = new URL(value);
    if (
      !['https:', 'ssh:', 'git:'].includes(url.protocol) ||
      (url.username && url.username !== 'git') ||
      url.password ||
      url.port
    )
      return null;
    const parts = url.pathname
      .replace(/\/+$/, '')
      .replace(/\.git$/, '')
      .split('/')
      .filter(Boolean);
    if (
      parts.length < 2 ||
      parts.some((part) => !/^[\w.-]+$/.test(part) || ['.', '..'].includes(part))
    )
      return null;
    if (['github.com', 'bitbucket.org'].includes(url.hostname) && parts.length !== 2) return null;
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname)) return null;
    const path = parts.join('/');
    return {
      id: `${url.hostname === 'github.com' ? '' : `${url.hostname}/`}${path}`.toLowerCase(),
      name: path,
      url: `https://${url.hostname}/${path}`,
    };
  } catch {
    return null;
  }
}

export function mergeRelationshipCatalogs(...catalogs: RelationshipCatalog[]): RelationshipCatalog {
  const repositories = new Map<string, RelationshipRepository>();
  const relationships = new Map<string, RepositoryRelationship>();
  for (const catalog of catalogs) {
    for (const repo of catalog.repositories) repositories.set(repo.id, repo);
    for (const edge of catalog.relationships) {
      if (edge.source === edge.target || !isDirectDependency(edge)) continue;
      const key = `${edge.source}|${edge.kind}|${edge.target}|${edge.context}`;
      const existing = relationships.get(key);
      relationships.set(
        key,
        existing
          ? {
              ...existing,
              evidence: [
                ...new Map(
                  [...existing.evidence, ...edge.evidence].map((item) => [
                    JSON.stringify(item),
                    item,
                  ])
                ).values(),
              ],
            }
          : edge
      );
    }
  }
  return {
    repositories: [...repositories.values()].sort((a, b) => a.id.localeCompare(b.id)),
    relationships: [...relationships.values()].sort((a, b) =>
      `${a.source}|${a.target}|${a.kind}|${a.context}`.localeCompare(
        `${b.source}|${b.target}|${b.kind}|${b.context}`
      )
    ),
  };
}
