import fs from 'node:fs';
import path from 'node:path';
import type { EngineCall, EngineDocument, EngineManifest } from '../packages/engine/src/types';
import { codeMapGraph, type CodeMapManifest } from '../src/lib/code-map-data';
import { ENTITY_HEIGHT, ENTITY_WIDTH, layoutEntityGraph } from '../src/lib/entity-graph';
import { createLocalBlockReader } from '../packages/engine/src/local-blocks';
import { symbolContainment } from '../src/lib/symbol-containment';

/** Generate a positioned map from the same immutable blocks as the structural index. */
export function buildCodeMap(
  stage: string,
  manifest: EngineManifest,
  directory = path.join(stage, 'code-map')
): void {
  const readBlock = createLocalBlockReader(stage, manifest);
  const read = <T>(hash: string): T => JSON.parse(readBlock(hash).toString()) as T;
  const docs = Object.values(manifest.documents)
    .flatMap((ref) => read<EngineDocument[]>(ref.hash))
    .filter((doc) => doc.kind !== 'text' && !doc.parentId)
    .sort(
      (a, b) =>
        a.path.localeCompare(b.path) || a.startLine - b.startLine || a.id.localeCompare(b.id)
    );
  const calls = Object.values(manifest.graph).flatMap((ref) => read<EngineCall[]>(ref.hash));
  const layout = layoutEntityGraph(codeMapGraph(docs, calls, symbolContainment(docs)));
  fs.mkdirSync(directory, { recursive: true });
  const chunks: CodeMapManifest['chunks'] = [];
  const chunkFor = new Map<string, number>();
  for (let i = 0; i < layout.nodes.length; i++)
    chunkFor.set(layout.nodes[i].id, Math.floor(i / 200));
  const groupedEdges = Array.from(
    { length: Math.ceil(layout.nodes.length / 200) },
    () => [] as typeof layout.edges
  );
  const neighbors = new Map<string, Map<string, string>>();
  for (const edge of layout.edges) {
    const index = chunkFor.get(edge.source);
    const targetIndex = chunkFor.get(edge.target);
    if (index === undefined || targetIndex === undefined) continue;
    groupedEdges[index].push(edge);
    for (const [source, target, targetChunk] of [
      [edge.source, edge.target, targetIndex],
      [edge.target, edge.source, index],
    ] as const) {
      const links = neighbors.get(source) ?? new Map<string, string>();
      links.set(target, `${targetChunk}.json`);
      neighbors.set(source, links);
    }
  }
  for (let i = 0; i < groupedEdges.length; i++) {
    const nodes = layout.nodes.slice(i * 200, (i + 1) * 200);
    const file = `${i}.json`;
    const nodeNeighbors = Object.fromEntries(
      nodes.map((node) => [
        node.id,
        [...(neighbors.get(node.id) ?? new Map<string, string>())].map(([id, file]) => ({
          id,
          file,
        })),
      ])
    );
    fs.writeFileSync(
      path.join(directory, file),
      JSON.stringify({ nodes, edges: groupedEdges[i], neighbors: nodeNeighbors })
    );
    chunks.push({
      file,
      paths: [...new Set(nodes.map((node) => node.path))],
      bounds: {
        left: Math.min(...nodes.map((node) => node.x)),
        top: Math.min(...nodes.map((node) => node.y)),
        right: Math.max(...nodes.map((node) => node.x + ENTITY_WIDTH)),
        bottom: Math.max(...nodes.map((node) => node.y + ENTITY_HEIGHT)),
      },
    });
  }
  const output: CodeMapManifest = {
    version: 2,
    signature: manifest.signature,
    width: layout.width,
    height: layout.height,
    chunks,
  };
  fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(output));
}
