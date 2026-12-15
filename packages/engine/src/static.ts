import type {
  BlockReference,
  EngineCall,
  EngineDocument,
  EngineManifest,
  EnginePostings,
  EngineQuery,
  EngineResponse,
} from './types';
import { QueryRuntime } from './retrieval';
import { isRecordEntity } from './entities';
import { createHttpBlockLoader, digest } from './http-blocks';
const partition = async (value: string) =>
  (await digest(new TextEncoder().encode(value))).slice(0, 2);
export type BlockLoader = (hash: string, signal?: AbortSignal) => Promise<Uint8Array>;
/** Identical immutable blocks serve native and on-demand browser reads. */
export class StaticEngine {
  private cache = new Map<string, Uint8Array>();
  private recordDocuments?: EngineDocument[];
  constructor(
    readonly manifest: EngineManifest,
    private runtime: QueryRuntime,
    private loader: BlockLoader
  ) {
    if (
      ![2, 3].includes(manifest.version) ||
      manifest.extractor !== 'tree-sitter-v2.1' ||
      (manifest.version === 3 && (!manifest.packs || !Object.keys(manifest.packs).length))
    )
      throw new Error('Incompatible structural index.');
  }
  private async bytes(reference: BlockReference, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (
      !/^[a-f0-9]{64}$/.test(reference.hash) ||
      !Number.isSafeInteger(reference.size) ||
      reference.size < 0
    )
      throw new Error('Invalid index block reference.');
    const hit = this.cache.get(reference.hash);
    if (hit) return hit;
    const bytes = await this.loader(reference.hash, signal);
    signal?.throwIfAborted();
    if (bytes.byteLength !== reference.size || (await digest(bytes)) !== reference.hash)
      throw new Error('Index block checksum mismatch.');
    const size = [...this.cache.values()].reduce((total, value) => total + value.byteLength, 0);
    if (size + bytes.byteLength > 16 * 1024 * 1024) this.cache.clear();
    if (bytes.byteLength <= 4 * 1024 * 1024) this.cache.set(reference.hash, bytes);
    return bytes;
  }
  private async docs(ids: Set<string>, signal?: AbortSignal) {
    const partitions = new Set(await Promise.all([...ids].map(partition)));
    const docs: EngineDocument[] = [];
    for (const key of [...partitions].sort()) {
      const reference = this.manifest.documents[key];
      if (!reference) continue;
      const values = JSON.parse(
        new TextDecoder().decode(await this.bytes(reference, signal))
      ) as EngineDocument[];
      docs.push(...values.filter((doc) => ids.has(doc.id)));
    }
    return docs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  async query(request: EngineQuery, signal?: AbortSignal): Promise<EngineResponse> {
    signal?.throwIfAborted();
    const started = performance.now();
    if (request.mode === 'entities' && request.entityFilter === 'all' && request.query === '*') {
      const documents: EngineDocument[] = [];
      const calls = new Map<string, EngineCall>();
      const blocks = [
        ...Object.values(this.manifest.documents).map((reference) => ({
          reference,
          kind: 'documents' as const,
        })),
        ...Object.values(this.manifest.graph).map((reference) => ({
          reference,
          kind: 'graph' as const,
        })),
      ];
      // Bound concurrency to keep large indexes from saturating the network and cache.
      for (let offset = 0; offset < blocks.length; offset += 8) {
        const batch = blocks.slice(offset, offset + 8);
        const values = await Promise.all(
          batch.map(async ({ reference }) =>
            JSON.parse(new TextDecoder().decode(await this.bytes(reference, signal)))
          )
        );
        for (let i = 0; i < batch.length; i++) {
          if (batch[i].kind === 'documents') {
            for (const doc of values[i] as EngineDocument[])
              if (doc.kind !== 'text' && !doc.parentId) documents.push(doc);
          } else {
            for (const call of values[i] as EngineCall[])
              if (call.target)
                calls.set(`${call.path}:${call.byte}:${call.source}:${call.target}`, call);
          }
        }
      }
      return {
        version: 2,
        snapshot: this.manifest.signature,
        complete: true,
        durationMs: performance.now() - started,
        definitions: documents,
        calls: [...calls.values()],
        results: [],
        context: '',
        tokens: 0,
        tokenizer: 'cl100k_base',
        unresolvedCalls: 0,
        totalEntities: documents.length,
      };
    }
    if (request.mode === 'entities' && request.entityFilter === 'records') {
      const documents: EngineDocument[] = this.recordDocuments ?? [];
      if (!this.recordDocuments && this.manifest.records)
        documents.push(
          ...(JSON.parse(
            new TextDecoder().decode(await this.bytes(this.manifest.records, signal))
          ) as EngineDocument[])
        );
      else if (!this.recordDocuments)
        // Older overview catalogs were capped before filtering. Read metadata so
        // functions cannot hide record types beyond that cap, including in search.
        for (const reference of Object.values(this.manifest.documents)) {
          const docs = JSON.parse(
            new TextDecoder().decode(await this.bytes(reference, signal))
          ) as EngineDocument[];
          documents.push(...docs.filter((doc) => !doc.parentId && isRecordEntity(doc)));
        }
      this.recordDocuments = documents;
      return {
        ...this.runtime.entities({
          request,
          documents,
          edges: [],
          postings: {},
          documentCount: documents.length,
          averageLength: 1,
        }),
        snapshot: this.manifest.signature,
        durationMs: performance.now() - started,
      };
    }
    if (request.mode === 'entities' && request.query === '*') {
      let documents: EngineDocument[] = [],
        edges: EngineCall[] = [];
      if (this.manifest.entities) {
        const catalog = JSON.parse(
          new TextDecoder().decode(await this.bytes(this.manifest.entities, signal))
        ) as { documents: EngineDocument[]; calls: EngineCall[] };
        documents = catalog.documents;
        edges = catalog.calls;
      } else {
        for (const reference of Object.values(this.manifest.documents)) {
          const docs = JSON.parse(
            new TextDecoder().decode(await this.bytes(reference, signal))
          ) as EngineDocument[];
          documents.push(...docs.filter((doc) => doc.kind !== 'text' && !doc.parentId));
          if (documents.length >= 80) {
            documents = documents.slice(0, 80);
            break;
          }
        }
        const partitions = new Set(await Promise.all(documents.map((doc) => partition(doc.id))));
        for (const key of [...partitions].sort()) {
          const reference = this.manifest.graph[key];
          if (reference)
            edges.push(
              ...(JSON.parse(
                new TextDecoder().decode(await this.bytes(reference, signal))
              ) as EngineCall[])
            );
        }
        edges = [
          ...new Map(edges.map((edge) => [`${edge.path}:${edge.byte}`, edge])).values(),
        ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.byte - b.byte));
      }
      return {
        ...this.runtime.entities({
          request,
          documents,
          edges,
          postings: {},
          documentCount: this.manifest.stats.symbolCount,
          averageLength: 1,
        }),
        version: 2,
        snapshot: this.manifest.signature,
        durationMs: performance.now() - started,
      };
    }
    const words = this.runtime.terms(request);
    const partitions = new Set(await Promise.all(words.map(partition)));
    const postings: EnginePostings = {};
    for (const key of [...partitions].sort()) {
      const reference = this.manifest.postings[key];
      if (!reference) continue;
      for (const [word, values] of Object.entries(
        this.runtime.decode(await this.bytes(reference, signal))
      ))
        if (words.includes(word)) postings[word] = values;
    }
    let complete = true;
    const ids = new Set<string>();
    for (const value of [request.query, ...(request.anchors ?? [])])
      if (/^[a-f0-9]{64}$/.test(value)) ids.add(value);
    for (const values of Object.values(postings).sort((a, b) => a.length - b.length))
      for (const [id] of values) {
        if (ids.size >= 4096 && !ids.has(id)) {
          complete = false;
          break;
        }
        ids.add(id);
      }
    const visited = new Set<string>();
    const edges: EngineCall[] = [];
    for (let depth = 0; depth < 2; depth++) {
      const partitions = new Set(await Promise.all([...ids].map(partition)));
      for (const key of [...partitions].sort()) {
        if (visited.has(key)) continue;
        visited.add(key);
        const reference = this.manifest.graph[key];
        if (!reference) continue;
        const calls = JSON.parse(
          new TextDecoder().decode(await this.bytes(reference, signal))
        ) as EngineCall[];
        for (const call of calls)
          if (ids.has(call.source) || (call.target && ids.has(call.target))) {
            if (call.target) {
              if (ids.size < 4096) {
                ids.add(call.target);
                ids.add(call.source);
              } else complete = false;
            }
            edges.push(call);
          }
      }
    }
    const uniqueEdges = [
      ...new Map(edges.map((edge) => [`${edge.path}:${edge.byte}`, edge])).values(),
    ].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.byte - b.byte));
    const docs = await this.docs(ids, signal);
    if (request.mode === 'entities') {
      const result = this.runtime.entities({
        request,
        documents: docs,
        edges: uniqueEdges,
        postings,
        documentCount: this.manifest.stats.symbolCount,
        averageLength: 1,
      });
      return {
        ...result,
        complete: complete && result.complete,
        version: 2,
        snapshot: this.manifest.signature,
        durationMs: performance.now() - started,
      };
    }
    if (['definition', 'references', 'callers', 'callees'].includes(request.mode ?? '')) {
      let definitions = docs.filter(
        (doc) =>
          doc.kind !== 'text' &&
          !doc.parentId &&
          (doc.name === request.query ||
            doc.qualifiedName === request.query ||
            doc.id === request.query ||
            doc.path === request.query)
      );
      if (request.sourcePath) {
        const targets = new Set(
          uniqueEdges
            .filter(
              (edge) =>
                edge.path === request.sourcePath &&
                edge.name === request.query &&
                (request.line === undefined || edge.line === request.line)
            )
            .flatMap((edge) => (edge.target ? [edge.target] : []))
        );
        if (targets.size === 1) definitions = docs.filter((doc) => targets.has(doc.id));
        else {
          const local = definitions.filter((doc) => doc.path === request.sourcePath);
          if (local.length === 1) definitions = local;
          else if (definitions.length > 1) definitions = [];
        }
      }
      const exact = new Set(definitions.map((doc) => doc.id));
      return {
        version: 2,
        snapshot: this.manifest.signature,
        complete,
        durationMs: performance.now() - started,
        definitions,
        relatedDocuments: docs,
        calls: uniqueEdges.filter((edge) =>
          request.mode === 'callees'
            ? exact.has(edge.source)
            : edge.target && exact.has(edge.target)
        ),
        results: [],
        context: '',
        tokens: 0,
        tokenizer: 'cl100k_base',
        unresolvedCalls: uniqueEdges.filter((edge) => edge.target === null).length,
      };
    }
    const rankInput = {
      request,
      documents: docs,
      postings,
      edges: uniqueEdges,
      documentCount: this.manifest.documentCount,
      averageLength: this.manifest.averageLength,
    };
    const candidateIds = new Set(this.runtime.candidates(rankInput));
    if (docs.length > 256) complete = false;
    for (let index = docs.length - 1; index >= 0; index--)
      if (!candidateIds.has(docs[index].id)) docs.splice(index, 1);
    for (const doc of docs)
      doc.content = new TextDecoder().decode(
        await this.bytes({ hash: doc.contentHash, size: doc.endByte - doc.startByte }, signal)
      );
    signal?.throwIfAborted();
    const result = this.runtime.rank(rankInput);
    return {
      ...result,
      version: 2,
      snapshot: this.manifest.signature,
      complete,
      durationMs: performance.now() - started,
    };
  }
}
export async function createHttpEngine(base: string, signal?: AbortSignal) {
  const response = await fetch(`${base}/manifest.json`, { signal });
  if (!response.ok) throw new Error(`Structural index unavailable (${response.status})`);
  const manifest = (await response.json()) as EngineManifest;
  return new StaticEngine(manifest, new QueryRuntime(), createHttpBlockLoader(base, manifest));
}
