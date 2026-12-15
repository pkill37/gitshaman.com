import Dagre from '@dagrejs/dagre';
import { ENTITY_HEIGHT, ENTITY_WIDTH } from './entity-graph-dimensions';
export { ENTITY_HEIGHT, ENTITY_WIDTH } from './entity-graph-dimensions';
import type { EngineResponse } from '../../packages/engine/src/types';
import type { LoadedCodeIndex } from './code-index';
import { isRecordEntity, RECORD_KINDS } from '../../packages/engine/src/entities';

interface EntityNode {
  id: string;
  name: string;
  kind: string;
  path: string;
  line: number;
  signature: string;
  language: string;
}
interface EntityEdge {
  id: string;
  source: string;
  target: string;
  sites: Array<{ path: string; line: number; evidence: string }>;
}
export interface EntityGraph {
  nodes: EntityNode[];
  edges: EntityEdge[];
  total: number;
  complete: boolean;
  relationshipsAvailable: boolean;
}
function entityKind(kind: string) {
  if (/interface|trait/.test(kind)) return 'interface';
  if (/struct/.test(kind)) return 'struct';
  if (/class/.test(kind)) return 'class';
  if (/enum/.test(kind)) return 'enum';
  if (/type|typedef/.test(kind)) return 'type';
  if (/function|method|constructor|variable_declarator/.test(kind)) return 'function';
  return kind;
}
export function graphFromResponse(response: EngineResponse): EntityGraph {
  const nodes = [
    ...new Map(
      (response.definitions ?? [])
        .filter((doc) => !doc.parentId && isRecordEntity(doc))
        .map((doc) => [
          doc.id,
          {
            id: doc.id,
            name: doc.qualifiedName || doc.name,
            kind: entityKind(doc.kind),
            path: doc.path,
            line: doc.startLine,
            signature: doc.signature,
            language: doc.language,
          },
        ])
    ).values(),
  ];
  const ids = new Set(nodes.map((node) => node.id));
  const edges = new Map<string, EntityEdge>();
  for (const call of response.calls ?? []) {
    if (!call.target || !ids.has(call.source) || !ids.has(call.target)) continue;
    const id = `${call.source}:${call.target}`;
    const edge = edges.get(id) ?? { id, source: call.source, target: call.target, sites: [] };
    if (!edge.sites.some((site) => site.path === call.path && site.line === call.line))
      edge.sites.push({ path: call.path, line: call.line, evidence: call.evidence });
    edges.set(id, edge);
  }
  return {
    nodes,
    edges: [...edges.values()],
    total: response.totalEntities ?? nodes.length,
    complete: response.complete,
    relationshipsAvailable: true,
  };
}
/** Legacy file edges do not identify symbol endpoints and must never become symbol edges. */
export function graphFromLegacyIndex(index: LoadedCodeIndex, query: string): EntityGraph {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const where = terms.map(() => '(lower(s.Name) LIKE ? OR lower(f.Path) LIKE ?)').join(' AND ');
  const statement = index.db.prepare(
    `SELECT s.Id,s.Name,s.Kind,s.Language,s.Signature,s.StartLine,f.Path FROM Symbols s JOIN Files f ON f.Id=s.FileId WHERE s.IsDefinition=1 AND s.Kind IN (${RECORD_KINDS.map(() => '?').join(',')}) AND trim(s.Name) != '' ${where ? `AND ${where}` : ''} ORDER BY f.Path,s.StartLine,s.Id LIMIT 81`
  );
  const nodes: EntityNode[] = [];
  try {
    statement.bind([...RECORD_KINDS, ...terms.flatMap((term) => [`%${term}%`, `%${term}%`])]);
    while (statement.step()) {
      const row = statement.getAsObject();
      nodes.push({
        id: `legacy:${index.buildSignature}:${row.Id}`,
        name: String(row.Name),
        kind: entityKind(String(row.Kind)),
        path: String(row.Path),
        line: Number(row.StartLine),
        signature: String(row.Signature ?? ''),
        language: String(row.Language),
      });
    }
  } finally {
    statement.free();
  }
  return {
    nodes: nodes.slice(0, 80),
    edges: [],
    total: nodes.length,
    complete: nodes.length <= 80,
    relationshipsAvailable: false,
  };
}
function layoutComponent(data: EntityGraph) {
  const graph = new Dagre.graphlib.Graph({ multigraph: true });
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ rankdir: 'TB', nodesep: 32, ranksep: 65, marginx: 24, marginy: 24 });
  for (const node of data.nodes)
    graph.setNode(node.id, { width: ENTITY_WIDTH, height: ENTITY_HEIGHT });
  for (const edge of data.edges) graph.setEdge(edge.source, edge.target, {}, edge.id);
  Dagre.layout(graph);
  return {
    width: graph.graph().width ?? 1,
    height: graph.graph().height ?? 1,
    nodes: data.nodes.map((node) => ({
      ...node,
      x: graph.node(node.id).x - ENTITY_WIDTH / 2,
      y: graph.node(node.id).y - ENTITY_HEIGHT / 2,
    })),
    edges: data.edges.map((edge) => ({
      ...edge,
      points: graph.edge({ v: edge.source, w: edge.target, name: edge.id }).points as Array<{
        x: number;
        y: number;
      }>,
    })),
  };
}

/** Stack independent components instead of pushing unrelated entities off a narrow sidebar. */
export function layoutEntityGraph(data: EntityGraph) {
  if (data.nodes.length > 200) {
    const columns = Math.ceil(Math.sqrt(data.nodes.length));
    const nodes = data.nodes.map((node, index) => ({
      ...node,
      x: 24 + (index % columns) * (ENTITY_WIDTH + 40),
      y: 24 + Math.floor(index / columns) * (ENTITY_HEIGHT + 48),
    }));
    const positions = new Map(nodes.map((node) => [node.id, node]));
    const edges = data.edges.flatMap((edge) => {
      const source = positions.get(edge.source),
        target = positions.get(edge.target);
      if (!source || !target) return [];
      const x = source.x + ENTITY_WIDTH / 2,
        y = source.y + ENTITY_HEIGHT / 2;
      return [
        {
          ...edge,
          points:
            edge.source === edge.target
              ? [
                  { x, y },
                  { x: source.x + ENTITY_WIDTH + 15, y: source.y - 15 },
                  { x, y: source.y },
                ]
              : [
                  { x, y },
                  { x: target.x + ENTITY_WIDTH / 2, y: target.y + ENTITY_HEIGHT / 2 },
                ],
        },
      ];
    });
    return {
      width: 48 + columns * (ENTITY_WIDTH + 40),
      height: 48 + Math.ceil(nodes.length / columns) * (ENTITY_HEIGHT + 48),
      nodes,
      edges,
    };
  }
  const neighbors = new Map(data.nodes.map((node) => [node.id, new Set<string>()]));
  for (const edge of data.edges) {
    neighbors.get(edge.source)?.add(edge.target);
    neighbors.get(edge.target)?.add(edge.source);
  }
  const remaining = new Set(neighbors.keys());
  const components: EntityGraph[] = [];
  while (remaining.size) {
    const queue = [remaining.values().next().value!],
      ids = new Set<string>();
    while (queue.length) {
      const id = queue.pop()!;
      if (!remaining.delete(id)) continue;
      ids.add(id);
      queue.push(...neighbors.get(id)!);
    }
    components.push({
      ...data,
      nodes: data.nodes.filter((node) => ids.has(node.id)),
      edges: data.edges.filter((edge) => ids.has(edge.source) && ids.has(edge.target)),
    });
  }
  components.sort(
    (a, b) =>
      b.edges.length - a.edges.length ||
      a.nodes[0].path.localeCompare(b.nodes[0].path) ||
      a.nodes[0].name.localeCompare(b.nodes[0].name)
  );
  const nodes: ReturnType<typeof layoutComponent>['nodes'] = [],
    edges: ReturnType<typeof layoutComponent>['edges'] = [];
  let width = 1,
    height = 0;
  for (const component of components) {
    const layout = layoutComponent(component);
    nodes.push(...layout.nodes.map((node) => ({ ...node, y: node.y + height })));
    edges.push(
      ...layout.edges.map((edge) => ({
        ...edge,
        points: edge.points.map((point) => ({ ...point, y: point.y + height })),
      }))
    );
    width = Math.max(width, layout.width);
    height += layout.height + 24;
  }
  return { width, height: Math.max(1, height), nodes, edges };
}
