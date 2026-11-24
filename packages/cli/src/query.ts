import path from 'node:path';
import { currentGeneration, type Snapshot } from './analysis';
import { queryEngine } from '../../engine/src/native';
import { readConfig, type Config } from './repository';
import type { EngineQuery, EngineResponse } from '../../engine/src/types';

export async function queryRepository(
  root: string,
  request: EngineQuery,
  signal?: AbortSignal
): Promise<EngineResponse> {
  const { directory, snapshot } = currentGeneration(root);
  return queryGeneration(directory, snapshot, readConfig(root), request, signal);
}

export async function queryGeneration(
  directory: string,
  snapshot: Snapshot,
  config: Config,
  request: EngineQuery,
  signal?: AbortSignal
): Promise<EngineResponse> {
  if (snapshot.version !== 2 || !snapshot.engine)
    throw new Error('This snapshot needs the native index. Run gitshaman analyze.');
  const retrieval: EngineQuery & { vector?: number[]; vectorIndex?: string } = { ...request };
  if (request.mode === 'hybrid') {
    const { vectorPointer } = await import('./vector-index');
    const { embeddingRequest, embeddingSignature, validateVectors } = await import('./embeddings');
    let pointer;
    try {
      pointer = vectorPointer(directory);
    } catch {
      throw new Error('Compatible embeddings are unavailable. Run gitshaman embed.');
    }
    if (pointer.signature !== embeddingSignature(config))
      throw new Error('Compatible embeddings are unavailable. Run gitshaman embed.');
    const [vector] = validateVectors(
      await embeddingRequest(config, [request.query], signal),
      1,
      pointer.dimension
    );
    retrieval.vector = vector;
    retrieval.vectorIndex = pointer.hash;
  }
  const response = await queryEngine(path.join(directory, 'engine'), retrieval, signal);
  return { ...response, freshness: { stale: null, changed: [] } };
}
