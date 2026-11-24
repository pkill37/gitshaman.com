import { createHttpEngine, type StaticEngine } from './static';
import type { EngineQuery } from './types';
const engines = new Map<string, Promise<StaticEngine>>();
const active = new Map<number, AbortController>();
self.onmessage = (
  event: MessageEvent<{
    id: number;
    cancel?: boolean;
    base: string;
    wasmUrl: string;
    request: EngineQuery;
  }>
) => {
  const { id, base, wasmUrl, request, cancel } = event.data;
  if (cancel) {
    active.get(id)?.abort();
    return;
  }
  const controller = new AbortController();
  active.set(id, controller);
  void (async () => {
    let engine = engines.get(base);
    if (!engine) {
      if (engines.size >= 2) engines.clear();
      engine = createHttpEngine(base, wasmUrl);
      engines.set(base, engine);
      void engine.catch(() => engines.delete(base));
    }
    const response = await (await engine).query(request, controller.signal);
    self.postMessage({ id, response });
  })()
    .catch((error) =>
      self.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
    )
    .finally(() => active.delete(id));
};
