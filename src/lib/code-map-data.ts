import type { EntityGraph } from './entity-graph';

export type CodeMapLayout = ReturnType<typeof import('./entity-graph').layoutEntityGraph>;
export interface CodeMapManifest {
  version: 2;
  signature: string;
  width: number;
  height: number;
  chunks: Array<{
    file: string;
    paths: string[];
    bounds: { left: number; top: number; right: number; bottom: number };
  }>;
}
export interface CodeMapChunk {
  nodes: CodeMapLayout['nodes'];
  edges: CodeMapLayout['edges'];
  neighbors: Record<string, Array<{ id: string; file: string }>>;
}

export function codeMapGraph(
  documents: Array<{
    id: string;
    name: string;
    qualifiedName: string;
    kind: string;
    path: string;
    startLine: number;
    signature: string;
    scope: string;
  }>,
  calls: Array<{
    source: string;
    target: string | null;
    path: string;
    line: number;
    evidence: string;
  }>,
  containment: Array<{
    source: string;
    target: string;
    path: string;
    line: number;
    evidence: string;
  }>
): EntityGraph {
  const nodes = documents.map((doc) => ({
    id: doc.id,
    name: doc.qualifiedName || doc.name,
    kind: doc.kind,
    path: doc.path,
    line: doc.startLine,
    signature: doc.signature,
    language: '',
  }));
  const ids = new Set(nodes.map((node) => node.id));
  const edges = new Map<string, EntityGraph['edges'][number]>();
  for (const relation of [...calls, ...containment]) {
    if (!relation.target || !ids.has(relation.source) || !ids.has(relation.target)) continue;
    const id = `${relation.source}:${relation.target}`;
    const edge = edges.get(id) ?? {
      id,
      source: relation.source,
      target: relation.target,
      sites: [],
    };
    if (
      !edge.sites.some(
        (site) =>
          site.path === relation.path &&
          site.line === relation.line &&
          site.evidence === relation.evidence
      )
    )
      edge.sites.push({ path: relation.path, line: relation.line, evidence: relation.evidence });
    edges.set(id, edge);
  }
  return {
    nodes,
    edges: [...edges.values()],
    total: nodes.length,
    complete: true,
    relationshipsAvailable: true,
  };
}
