import type { EnginePostings, EngineQuery, EngineResponse } from './types';
interface Exports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  allocate: (size: number) => number;
  release: (pointer: number, size: number) => void;
  entity_graph: (pointer: number, size: number) => void;
  rank_json: (pointer: number, size: number) => void;
  decode_postings: (pointer: number, size: number) => void;
  candidate_ids: (pointer: number, size: number) => void;
  query_terms: (pointer: number, size: number) => void;
  output_pointer: () => number;
  output_length: () => number;
}
export class WasmEngine {
  private constructor(private readonly api: Exports) {}
  static async create(bytes: ArrayBuffer | Uint8Array): Promise<WasmEngine> {
    const { instance } = await WebAssembly.instantiate(bytes as BufferSource, {});
    return new WasmEngine(instance.exports as Exports);
  }
  private call<T>(
    method: 'rank_json' | 'decode_postings' | 'query_terms' | 'candidate_ids' | 'entity_graph',
    bytes: Uint8Array
  ): T {
    const pointer = this.api.allocate(bytes.byteLength);
    try {
      new Uint8Array(this.api.memory.buffer, pointer, bytes.byteLength).set(bytes);
      this.api[method](pointer, bytes.byteLength);
      const text = new TextDecoder().decode(
        new Uint8Array(this.api.memory.buffer, this.api.output_pointer(), this.api.output_length())
      );
      const result = JSON.parse(text);
      if (result?.error) throw new Error(String(result.error));
      return result as T;
    } finally {
      this.api.release(pointer, bytes.byteLength);
    }
  }
  terms(query: EngineQuery) {
    return this.call<string[]>('query_terms', new TextEncoder().encode(JSON.stringify(query)));
  }
  decode(bytes: Uint8Array) {
    return this.call<EnginePostings>('decode_postings', bytes);
  }
  candidates(input: unknown) {
    return this.call<string[]>('candidate_ids', new TextEncoder().encode(JSON.stringify(input)));
  }
  entities(input: unknown) {
    return this.call<EngineResponse>(
      'entity_graph',
      new TextEncoder().encode(JSON.stringify(input))
    );
  }
  rank(input: unknown) {
    return this.call<EngineResponse>('rank_json', new TextEncoder().encode(JSON.stringify(input)));
  }
}
