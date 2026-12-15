import path from 'node:path';
import { currentGeneration, type Snapshot } from './analysis';
import { queryEngine } from '../../engine/src/native';
import { safeRelative } from './repository';
import type { EngineQuery, EngineResponse } from '../../engine/src/types';

function validateQuery(value: unknown): asserts value is EngineQuery {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Query request must be an object.');
  const args = value as Record<string, unknown>;
  const fields = [
    'query',
    'anchors',
    'knownSymbols',
    'maxTokens',
    'limit',
    'scope',
    'sourcePath',
    'line',
    'mode',
    'entityFilter',
  ];
  for (const key of Object.keys(args))
    if (!fields.includes(key)) throw new Error(`Unknown argument: ${key}`);
  if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 2000)
    throw new Error('query requires 1–2000 characters.');
  if (
    args.maxTokens !== undefined &&
    (!Number.isInteger(args.maxTokens) ||
      Number(args.maxTokens) < 1 ||
      Number(args.maxTokens) > 65536)
  )
    throw new Error('maxTokens must be 1–65536.');
  if (
    args.limit !== undefined &&
    (!Number.isInteger(args.limit) || Number(args.limit) < 1 || Number(args.limit) > 1000)
  )
    throw new Error('limit must be 1–1000.');
  for (const [field, limit] of [
    ['anchors', 32],
    ['knownSymbols', 256],
  ] as const)
    if (
      args[field] !== undefined &&
      (!Array.isArray(args[field]) ||
        args[field].length > limit ||
        !args[field].every((entry: unknown) => typeof entry === 'string' && entry.length <= 2000))
    )
      throw new Error(`Invalid ${field}.`);
  if (args.scope !== undefined && (typeof args.scope !== 'string' || !safeRelative(args.scope)))
    throw new Error('scope must be repository-relative.');
  if (
    args.mode !== undefined &&
    !['structural', 'entities', 'definition', 'references', 'callers', 'callees'].includes(
      String(args.mode)
    )
  )
    throw new Error('Unknown retrieval mode.');
  if (args.entityFilter !== undefined && !['records', 'all'].includes(String(args.entityFilter)))
    throw new Error('Unknown entity filter.');
  if (
    args.sourcePath !== undefined &&
    (typeof args.sourcePath !== 'string' || !safeRelative(args.sourcePath))
  )
    throw new Error('sourcePath must be repository-relative.');
  if (args.line !== undefined && (!Number.isInteger(args.line) || Number(args.line) < 1))
    throw new Error('line must be positive.');
}

export async function queryRepository(
  root: string,
  request: EngineQuery,
  signal?: AbortSignal
): Promise<EngineResponse> {
  signal?.throwIfAborted();
  validateQuery(request);
  const { directory, snapshot } = currentGeneration(root);
  return queryGeneration(directory, snapshot, request, signal);
}

export async function queryGeneration(
  directory: string,
  snapshot: Snapshot,
  request: EngineQuery,
  signal?: AbortSignal
): Promise<EngineResponse> {
  if (snapshot.version !== 2 || !snapshot.engine)
    throw new Error('This snapshot needs the native index. Run gitshaman analyze.');
  const response = await queryEngine(path.join(directory, 'engine'), request, signal);
  return { ...response, freshness: { stale: null, changed: [] } };
}
