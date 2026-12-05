import { Tiktoken } from 'js-tiktoken/lite';
import cl100k from 'js-tiktoken/ranks/cl100k_base';
import { isRecordEntity } from './entities';
import type {
  EngineCall,
  EngineDocument,
  EnginePostings,
  EngineQuery,
  EngineResponse,
} from './types';

export interface RankInput {
  request: EngineQuery;
  documents: EngineDocument[];
  postings: EnginePostings;
  edges: EngineCall[];
  documentCount: number;
  averageLength: number;
}
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = (scores: Map<string, number>) =>
  [...scores].sort((a, b) => b[1] - a[1] || compare(a[0], b[0]));
let tokenizer: Tiktoken | undefined;
const tokens = (text: string) => (tokenizer ??= new Tiktoken(cl100k)).encode(text, 'all').length;
const scoped = (doc: EngineDocument, scope?: string) =>
  !scope || doc.path === scope || doc.path.startsWith(`${scope.replace(/\/$/, '')}/`);

export function identifierTerms(text: string): string[] {
  return (text.match(/[\p{L}\p{N}_]+/gu) ?? []).flatMap((word) => {
    const pieces = word
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1_$2')
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1_$2')
      .split('_')
      .filter(Boolean);
    return [
      word.toLowerCase(),
      ...(pieces.length > 1 ? pieces.map((part) => part.toLowerCase()) : []),
    ];
  });
}
const stop = new Set(
  'the a an is are what where how does do who which this that for to in of and'.split(' ')
);

function scores(input: RankInput) {
  const { request } = input;
  const docs = new Map(
    input.documents.filter((doc) => scoped(doc, request.scope)).map((doc) => [doc.id, doc])
  );
  const lexical = new Map<string, number>(),
    coverage = new Map<string, number>();
  const words = new QueryRuntime().terms(request);
  for (const word of words) {
    const postings = input.postings[word] ?? [];
    const n = Math.max(1, input.documentCount),
      df = Math.min(postings.length, input.documentCount);
    const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
    for (const [id, tf] of postings) {
      const doc = docs.get(id);
      if (!doc) continue;
      coverage.set(id, (coverage.get(id) ?? 0) + 1);
      const normalization = 1.2 * (0.25 + (0.75 * doc.length) / Math.max(1, input.averageLength));
      lexical.set(id, (lexical.get(id) ?? 0) + (idf * tf * 2.2) / (tf + normalization));
    }
  }
  for (const [id, value] of lexical) {
    const doc = docs.get(id)!;
    const names = identifierTerms(doc.name);
    lexical.set(
      id,
      (value + 2 * words.filter((word) => names.includes(word)).length) *
        coverage.get(id)! *
        (doc.kind === 'text' ? 0.5 : 1)
    );
  }
  const exact = new Map<string, number>();
  for (const [id, doc] of docs)
    if (
      [doc.id, doc.name, doc.qualifiedName, doc.path].some(
        (name) => name === request.query || request.anchors?.includes(name)
      )
    )
      exact.set(id, 1);
  const values = new Map<string, number>(),
    evidence = new Map<string, string[]>();
  for (const [label, channel] of [
    ['identifier/BM25', lexical],
    ['exact symbol/path', exact],
  ] as const) {
    sorted(channel).forEach(([id], position) => {
      if (!docs.has(id)) return;
      values.set(id, (values.get(id) ?? 0) + 1 / (60 + position));
      evidence.set(id, [...(evidence.get(id) ?? []), label]);
    });
  }
  let frontier = new Set([
    ...exact.keys(),
    ...sorted(values)
      .slice(0, 8)
      .map(([id]) => id),
  ]);
  for (let depth = 0; depth < 2; depth++) {
    const next = new Set<string>();
    for (const edge of input.edges) {
      if (!edge.target) continue;
      const id = frontier.has(edge.source)
        ? edge.target
        : frontier.has(edge.target)
          ? edge.source
          : undefined;
      if (!id || !docs.has(id)) continue;
      if (!values.has(id)) values.set(id, 0.008 / (depth + 1));
      evidence.set(id, [...(evidence.get(id) ?? []), `resolved call at ${edge.path}:${edge.line}`]);
      next.add(id);
    }
    frontier = next;
  }
  return { docs, values, evidence, exact };
}

/** Shared browser/Node retrieval over the C indexer's immutable artifacts. */
export class QueryRuntime {
  terms(request: EngineQuery): string[] {
    return [
      ...new Set([
        ...identifierTerms(request.query).filter((word) => !stop.has(word)),
        ...(request.anchors ?? []).flatMap(identifierTerms),
      ]),
    ]
      .sort(compare)
      .slice(0, 32);
  }
  decode(bytes: Uint8Array): EnginePostings {
    let position = 4;
    if (new TextDecoder().decode(bytes.subarray(0, 4)) !== 'GSP2')
      throw new Error('Unsupported postings format');
    const number = () => {
      let value = 0;
      for (let shift = 0; shift < 35; shift += 7) {
        const byte = bytes[position++];
        if (byte === undefined) throw new Error('Truncated postings');
        if (shift === 28 && byte > 15) throw new Error('Overflowing postings integer');
        value += (byte & 127) * 2 ** shift;
        if (!(byte & 128)) return value;
      }
      throw new Error('Invalid postings integer');
    };
    const string = () => {
      const length = number();
      if (position + length > bytes.length) throw new Error('Truncated posting string');
      const value = new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(position, position + length)
      );
      position += length;
      return value;
    };
    const count = number(),
      result: EnginePostings = Object.create(null);
    if (count > bytes.length) throw new Error('Invalid posting count');
    for (let index = 0; index < count; index++) {
      const term = string(),
        size = number();
      if (size > bytes.length) throw new Error('Invalid posting list');
      result[term] = Array.from({ length: size }, () => [string(), number()]);
    }
    if (position !== bytes.length) throw new Error('Trailing posting bytes');
    return result;
  }
  candidates(input: RankInput): string[] {
    const { values, exact } = scores(input);
    return sorted(values)
      .sort(
        (a, b) =>
          Number(exact.has(b[0])) - Number(exact.has(a[0])) || b[1] - a[1] || compare(a[0], b[0])
      )
      .slice(0, 256)
      .map(([id]) => id);
  }
  entities(input: RankInput): EngineResponse {
    const { request } = input;
    const limit = Math.max(1, Math.min(request.limit || 80, 120)),
      query = request.query.toLowerCase(),
      overview = query === '*';
    const docs = new Map(
      input.documents
        .filter(
          (doc) =>
            doc.kind !== 'text' &&
            !doc.parentId &&
            scoped(doc, request.scope) &&
            (request.entityFilter !== 'records' || isRecordEntity(doc))
        )
        .map((doc) => [doc.id, doc])
    );
    const seeds = input.documents.filter(
      (doc) =>
        docs.has(doc.id) &&
        (overview ||
          doc.id === request.query ||
          query
            .split(/\s+/)
            .every((word) =>
              `${doc.name} ${doc.qualifiedName} ${doc.path} ${doc.kind}`
                .toLowerCase()
                .includes(word)
            ))
    );
    if (!overview || request.entityFilter === 'records')
      seeds.sort(
        (a, b) =>
          Number(a.name.toLowerCase() !== query) - Number(b.name.toLowerCase() !== query) ||
          compare(a.path, b.path) ||
          a.startLine - b.startLine ||
          compare(a.id, b.id)
      );
    let complete = seeds.length <= limit;
    const selected = new Set(seeds.slice(0, limit).map((doc) => doc.id));
    for (let depth = 0; depth < 2; depth++) {
      const before = new Set(selected);
      for (const edge of input.edges) {
        if (!edge.target || (!before.has(edge.source) && !before.has(edge.target))) continue;
        for (const id of [edge.source, edge.target]) {
          if (!docs.has(id) || selected.has(id)) continue;
          if (selected.size < limit) selected.add(id);
          else complete = false;
        }
      }
    }
    const edges = input.edges.filter(
      (edge) => edge.target && selected.has(edge.source) && selected.has(edge.target)
    );
    const definitions = [...docs.values()]
      .filter((doc) => selected.has(doc.id))
      .sort((a, b) => compare(a.id, b.id));
    return {
      version: 2,
      snapshot: '',
      durationMs: 0,
      definitions,
      relatedDocuments: definitions,
      calls: edges.slice(0, 400),
      results: [],
      context: '',
      tokens: 0,
      tokenizer: 'cl100k_base',
      unresolvedCalls: input.edges.filter((edge) => !edge.target).length,
      totalEntities: request.entityFilter === 'records' ? seeds.length : input.documentCount,
      complete:
        complete &&
        edges.length <= 400 &&
        (request.entityFilter === 'records' ||
          !overview ||
          input.documentCount <= definitions.length),
    };
  }
  rank(input: RankInput): EngineResponse {
    const { request } = input,
      budget = Math.min(request.maxTokens || 4096, 65536),
      limit = Math.min(request.limit || 20, 100);
    const { docs, values, evidence, exact } = scores(input);
    const candidates = sorted(values),
      selectedTerms = new Set<string>(),
      selectedHashes = new Set<string>();
    const novelty = new Map(
      [...docs].map(([id, doc]) => [id, new Set(identifierTerms(`${doc.name} ${doc.signature}`))])
    );
    let context = '',
      used = 0;
    const results: EngineResponse['results'] = [];
    while (candidates.length && results.length < limit) {
      if (budget - used < 12 || (results.length && budget - used < 32)) break;
      const value = ([id, score]: [string, number]) => {
        const doc = docs.get(id)!,
          words = novelty.get(id)!;
        const overlap =
          [...words].filter((word) => selectedTerms.has(word)).length / Math.max(1, words.size);
        const known = request.knownSymbols?.some((name) => name === doc.name || name === id);
        return score * (1 - 0.4 * overlap) * (known ? 0.3 : 1) + (exact.has(id) ? 1 : 0);
      };
      candidates.sort((a, b) => value(b) - value(a) || compare(a[0], b[0]));
      const [id, score] = candidates.shift()!,
        doc = docs.get(id)!;
      if ((selectedHashes.has(doc.contentHash) && !exact.has(id)) || !doc.content) continue;
      const header = (end: number) =>
        `\n[${doc.path}:${doc.startLine}-${end}] ${doc.qualifiedName}\n`;
      if (results.length && tokens(header(doc.endLine)) + 4 > budget - used) continue;
      let snippet = doc.content,
        endLine = doc.endLine;
      if (tokens(context + header(endLine) + snippet) > budget) {
        const lines = snippet.match(/[^\n]*\n|[^\n]+$/g) ?? [];
        const boundaries = [0];
        for (const line of lines) boundaries.push(boundaries.at(-1)! + line.length);
        let low = 0,
          high = boundaries.length;
        while (low + 1 < high) {
          const middle = Math.floor((low + high) / 2);
          if (tokens(context + header(endLine) + snippet.slice(0, boundaries[middle])) <= budget)
            low = middle;
          else high = middle;
        }
        snippet = snippet.slice(0, boundaries[low]);
        if (!snippet.trim()) continue;
        endLine = doc.startLine + (snippet.match(/[^\n]*\n|[^\n]+$/g)?.length ?? 1) - 1;
      }
      if (tokens(context + header(endLine) + snippet) > budget) continue;
      context += header(endLine) + snippet;
      used = tokens(context);
      for (const word of novelty.get(id)!) selectedTerms.add(word);
      selectedHashes.add(doc.contentHash);
      results.push({
        id,
        path: doc.path,
        name: doc.qualifiedName,
        startLine: doc.startLine,
        endLine,
        snippet,
        score,
        evidence: evidence.get(id) ?? [],
      });
    }
    return {
      version: 2,
      snapshot: '',
      complete: true,
      durationMs: 0,
      results,
      context,
      tokens: tokens(context),
      tokenizer: 'cl100k_base',
      unresolvedCalls: input.edges.filter((edge) => !edge.target).length,
    };
  }
}
