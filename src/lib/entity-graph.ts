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
  // Older indexes collapse record declarations and typedefs into generic types.
  const kinds = [...RECORD_KINDS, 'type', 'typedef'];
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const where = terms.map(() => '(lower(s.Name) LIKE ? OR lower(f.Path) LIKE ?)').join(' AND ');
  const statement = index.db.prepare(
    `SELECT s.Id,s.Name,s.Kind,s.Language,s.Signature,s.StartLine,f.Path FROM Symbols s JOIN Files f ON f.Id=s.FileId WHERE s.IsDefinition=1 AND s.Kind IN (${kinds.map(() => '?').join(',')}) AND trim(s.Name) != '' ${where ? `AND ${where}` : ''} ORDER BY f.Path,s.StartLine,s.Id LIMIT 81`
  );
  const nodes: EntityNode[] = [];
  try {
    statement.bind([...kinds, ...terms.flatMap((term) => [`%${term}%`, `%${term}%`])]);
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
