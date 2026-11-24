import Dagre from '@dagrejs/dagre';
import type { RepositoryRelationship } from './repository-relationship-types';
import type { ExplorationNode } from './repository-relationships';

export const EXPLORATION_NODE_WIDTH = 196;
export const EXPLORATION_NODE_HEIGHT = 92;
export function layoutRepositoryExploration(
  nodes: ExplorationNode[],
  relationships: RepositoryRelationship[]
) {
  const graph = new Dagre.graphlib.Graph({ multigraph: true });
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ rankdir: 'LR', nodesep: 36, ranksep: 190, marginx: 24, marginy: 24 });
  for (const node of nodes)
    graph.setNode(node.id, { width: EXPLORATION_NODE_WIDTH, height: EXPLORATION_NODE_HEIGHT });
  const edges = relationships.filter(
    (edge) => graph.hasNode(edge.source) && graph.hasNode(edge.target)
  );
  edges.forEach((edge, index) =>
    graph.setEdge(edge.source, edge.target, { width: 160, height: 24 }, String(index))
  );
  Dagre.layout(graph);
  return {
    width: graph.graph().width ?? 1,
    height: graph.graph().height ?? 1,
    nodes: nodes.map((node) => ({
      ...node,
      x: graph.node(node.id).x - EXPLORATION_NODE_WIDTH / 2,
      y: graph.node(node.id).y - EXPLORATION_NODE_HEIGHT / 2,
    })),
    edges: edges.map((edge, index) => ({
      ...edge,
      id: `${edge.source}|${edge.target}|${edge.kind}|${edge.context}`,
      ...(graph.edge({ v: edge.source, w: edge.target, name: String(index) }) as {
        x: number;
        y: number;
        points: { x: number; y: number }[];
      }),
    })),
  };
}
