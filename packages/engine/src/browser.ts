import type { EngineQuery, EngineResponse } from './types';
export class BrowserEngine {
  private sequence = 0;
  private worker?: Worker;
  private pending = new Map<
    number,
    { resolve: (value: EngineResponse) => void; reject: (error: Error) => void }
  >();
  constructor(
    private base: string,
    private wasmUrl = '/engine/engine.wasm'
  ) {}
  private runtime() {
    if (this.worker) return this.worker;
    const worker = new Worker('/engine/worker.js', { type: 'module' });
    this.worker = worker;
    worker.onmessage = (
      event: MessageEvent<{ id: number; response?: EngineResponse; error?: string }>
    ) => {
      const next = this.pending.get(event.data.id);
      if (!next) return;
      this.pending.delete(event.data.id);
      if (event.data.error) next.reject(new Error(event.data.error));
      else next.resolve(event.data.response!);
    };
    worker.onerror = () => {
      for (const next of this.pending.values()) next.reject(new Error('Search worker failed.'));
      this.pending.clear();
      if (this.worker === worker) this.worker = undefined;
      worker.terminate();
    };
    return worker;
  }
  async query(request: EngineQuery, signal?: AbortSignal): Promise<EngineResponse> {
    signal?.throwIfAborted();
    const worker = this.runtime();
    const id = ++this.sequence;
    const abort = () => {
      this.pending.get(id)?.reject(new Error('Search cancelled'));
      this.pending.delete(id);
      worker.postMessage({ id, cancel: true });
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<EngineResponse>((resolve, reject) => {
        this.pending.set(id, { resolve, reject });
        worker.postMessage({ id, base: this.base, wasmUrl: this.wasmUrl, request });
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  close() {
    for (const next of this.pending.values()) next.reject(new Error('Search worker closed'));
    this.pending.clear();
    this.worker?.terminate();
    this.worker = undefined;
  }
}
