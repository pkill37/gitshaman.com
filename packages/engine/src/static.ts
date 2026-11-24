import type {
  BlockReference,
  EngineCall,
  EngineDocument,
  EngineManifest,
  EnginePostings,
  EngineQuery,
  EngineResponse,
} from './types';
import { WasmEngine } from './wasm';
export async function digest(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)),
    (value) => value.toString(16).padStart(2, '0')
  ).join('');
}
export const partition = async (value: string) =>
  (await digest(new TextEncoder().encode(value))).slice(0, 2);
export type BlockLoader = (hash: string, signal?: AbortSignal) => Promise<Uint8Array>;
/** Identical immutable blocks serve native mmap reads and on-demand browser reads. */
export class StaticEngine {
  private cache = new Map<string, Uint8Array>();
  constructor(
    readonly manifest: EngineManifest,
    private wasm: WasmEngine,
    private loader: BlockLoader
  ) {
    if (manifest.version !== 2 || manifest.extractor !== 'tree-sitter-v2.1')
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
        ...this.wasm.entities({
          request,
          documents,
          edges,
          postings: {},
          documentCount: this.manifest.stats.symbolCount,
          averageLength: 1,
          vectorScores: {},
        }),
        version: 2,
        snapshot: this.manifest.signature,
        durationMs: performance.now() - started,
      };
    }
    const words = this.wasm.terms(request);
    const partitions = new Set(await Promise.all(words.map(partition)));
    const postings: EnginePostings = {};
    for (const key of [...partitions].sort()) {
      const reference = this.manifest.postings[key];
      if (!reference) continue;
      for (const [word, values] of Object.entries(
        this.wasm.decode(await this.bytes(reference, signal))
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
      const result = this.wasm.entities({
        request,
        documents: docs,
        edges: uniqueEdges,
        postings,
        documentCount: this.manifest.stats.symbolCount,
        averageLength: 1,
        vectorScores: {},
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
      vectorScores: {},
    };
    const candidateIds = new Set(this.wasm.candidates(rankInput));
    if (docs.length > 256) complete = false;
    for (let index = docs.length - 1; index >= 0; index--)
      if (!candidateIds.has(docs[index].id)) docs.splice(index, 1);
    for (const doc of docs)
      doc.content = new TextDecoder().decode(
        await this.bytes({ hash: doc.contentHash, size: doc.endByte - doc.startByte }, signal)
      );
    signal?.throwIfAborted();
    const result = this.wasm.rank(rankInput);
    return {
      ...result,
      version: 2,
      snapshot: this.manifest.signature,
      complete,
      durationMs: performance.now() - started,
    };
  }
}
export async function createHttpEngine(base: string, wasmUrl: string, signal?: AbortSignal) {
  const response = await fetch(`${base}/manifest.json`, { signal });
  if (!response.ok) throw new Error(`Structural index unavailable (${response.status})`);
  const manifest = (await response.json()) as EngineManifest;
  const wasmResponse = await fetch(wasmUrl, { signal });
  if (!wasmResponse.ok) throw new Error('Search engine runtime unavailable.');
  const wasm = await WasmEngine.create(await wasmResponse.arrayBuffer());
  return new StaticEngine(manifest, wasm, async (hash, signal) => {
    const url = `${base}/blocks/${hash}`;
    let cache: Cache | undefined;
    try {
      cache = await caches.open('gitshaman-engine-blocks-v2');
      const hit = await cache.match(url);
      if (hit) return new Uint8Array(await hit.arrayBuffer());
    } catch {
      /* Memory-only retrieval remains available. */
    }
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error(`Index block unavailable (${response.status})`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if ((await digest(bytes)) !== hash) throw new Error('Index block checksum mismatch.');
    try {
      await cache?.put(url, new Response(bytes));
    } catch {
      /* Browser storage may be full. */
    }
    return bytes;
  });
}
