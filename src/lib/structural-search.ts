import { BrowserEngine } from '../../packages/engine/src/browser';
import type { EngineQuery, EngineResponse } from '../../packages/engine/src/types';
import { getRepositoryDataSource } from './repository-data-source';
import { buildCuratedRepoUrlForSource, type CuratedRepoSourceMode } from './curated-content-url';
import { isCuratedRepo } from './curated-repos';
export interface StructuralSearch {
  close?: () => void;
  query: (request: EngineQuery, signal?: AbortSignal) => Promise<EngineResponse>;
}
const sources = new Map<string, Promise<StructuralSearch | null>>();
export function getStructuralSearch(
  owner: string,
  repo: string,
  revision: string,
  sourceMode: CuratedRepoSourceMode
): Promise<StructuralSearch | null> {
  const local = getRepositoryDataSource(owner, repo);
  if (local?.query) return Promise.resolve({ query: local.query.bind(local) });
  if (!isCuratedRepo(owner, repo)) return Promise.resolve(null);
  const base = buildCuratedRepoUrlForSource(owner, repo, revision, 'engine', sourceMode);
  let source = sources.get(base);
  if (source) {
    sources.delete(base);
    sources.set(base, source);
  }
  if (!source) {
    while (sources.size >= 2) {
      const oldest = sources.keys().next().value!;
      const previous = sources.get(oldest)!;
      sources.delete(oldest);
      void previous.then((engine) => engine?.close?.()).catch(() => undefined);
    }
    source = (async () => {
      const response = await fetch(`${base}/manifest.json`);
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`Structural index unavailable (${response.status})`);
      const manifest = await response.json();
      if (manifest.version !== 2 && manifest.version !== 3)
        throw new Error('Incompatible structural index.');
      return new BrowserEngine(base);
    })();
    sources.set(base, source);
    void source.catch(() => sources.delete(base));
  }
  return source;
}
