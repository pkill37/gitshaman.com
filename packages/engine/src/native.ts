import { packedBlockRange } from './packed-blocks';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { StaticEngine } from './static';
import { QueryRuntime } from './retrieval';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { EngineManifest, EngineQuery, EngineResponse } from './types';

function engineBinary(): string {
  const executable = 'gitshaman-indexer';
  const candidates = [
    process.env.GITSHAMAN_INDEXER,
    fileURLToPath(new URL(`./native/${executable}`, import.meta.url)),
    fileURLToPath(new URL(`../dist/${executable}`, import.meta.url)),
    fileURLToPath(new URL(`../../../indexer/build/${executable}`, import.meta.url)),
  ];
  const binary = candidates.find(
    (candidate): candidate is string => !!candidate && fs.existsSync(candidate)
  );
  if (!binary)
    throw new Error('Native engine is missing. Reinstall GitShaman or run npm run engine:build.');
  return binary;
}
export class NativeEngine {
  constructor(private readonly onProgress?: (message: string) => void) {}
  private child?: ChildProcessWithoutNullStreams;
  private pending: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> =
    [];
  private idle?: ReturnType<typeof setTimeout>;
  private start() {
    if (this.child) return this.child;
    const child = spawn(engineBinary(), [], { stdio: 'pipe', windowsHide: true });
    this.child = child;
    let stderr = '';
    child.stderr.on('data', (bytes: Buffer) => {
      stderr = (stderr + bytes.toString()).slice(-16000);
    });
    const progress = createInterface({ input: child.stderr });
    progress.on('line', (line) => {
      if (line.startsWith('[engine]')) this.onProgress?.(line);
    });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const next = this.pending.shift();
      if (!next) return;
      try {
        const response = JSON.parse(line);
        if (response.error) next.reject(new Error(String(response.error)));
        else next.resolve(Object.hasOwn(response, 'result') ? response.result : response);
      } catch (error) {
        next.reject(error instanceof Error ? error : new Error(String(error)));
      }
      if (!this.pending.length) this.idle = setTimeout(() => this.close(), 1000);
    });
    child.on('error', (error) => {
      if (this.child === child) this.fail(error);
    });
    child.on('exit', (code) => {
      if (this.child === child) {
        this.child = undefined;
        this.fail(new Error(`Native engine exited (${code}): ${stderr}`));
      }
      lines.close();
      progress.close();
    });
    return child;
  }
  private fail(error: Error) {
    for (const item of this.pending.splice(0)) item.reject(error);
  }
  close() {
    clearTimeout(this.idle);
    const child = this.child;
    this.child = undefined;
    this.fail(new Error('Native engine stopped'));
    child?.stdin.end();
    child?.kill();
  }
  async request<T>(input: unknown, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    clearTimeout(this.idle);
    const child = this.start();
    let cancel: ((error: Error) => void) | undefined;
    // Keep the queue entry until its reply arrives, so cancellation cannot shift another reply.
    const abort = () => cancel?.(new Error('Native request cancelled'));
    signal?.addEventListener('abort', abort, { once: true });
    try {
      return await new Promise<T>((resolve, reject) => {
        cancel = reject;
        this.pending.push({ resolve: (value) => resolve(value as T), reject });
        child.stdin.write(`${JSON.stringify(input)}\n`, (error) => {
          if (error) this.fail(error);
        });
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  query(directory: string, request: EngineQuery, signal?: AbortSignal) {
    if (!request.query.trim() || request.query.length > 2000)
      throw new Error('Search requires 1–2000 characters.');
    return queryLocalEngine(directory, request, signal);
  }
}
export const queryEngine = (directory: string, query: EngineQuery, signal?: AbortSignal) =>
  queryLocalEngine(directory, query, signal);
export async function buildEngine(
  input: {
    root: string;
    output: string;
    cache: string;
    signature: string;
    files: Array<{ path: string; hash?: string }>;
    force?: boolean;
    skipParserCache?: boolean;
    progress?: boolean;
    selectTextFiles?: boolean;
  },
  signal?: AbortSignal,
  onProgress?: (message: string) => void
): Promise<EngineManifest> {
  const worker = new NativeEngine(onProgress);
  const abort = () => worker.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await worker.request<EngineManifest>(
      { op: 'build', request: { ...input, progress: input.progress ?? !!onProgress } },
      signal
    );
  } finally {
    signal?.removeEventListener('abort', abort);
    worker.close();
  }
}
export const artifactDirectory = (generation: string) => path.join(generation, 'engine');

async function queryLocalEngine(
  directory: string,
  request: EngineQuery,
  signal?: AbortSignal
): Promise<EngineResponse> {
  signal?.throwIfAborted();
  if (!request.query.trim() || request.query.length > 2000)
    throw new Error('Search requires 1–2000 characters.');
  const manifest = JSON.parse(
    fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')
  ) as EngineManifest;
  const indexes = new Map<string, Record<string, [number, number]>>();
  const read = (file: string) => fs.readFileSync(path.join(directory, file));
  const hash = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
  const engine = new StaticEngine(manifest, new QueryRuntime(), async (id) => {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid block identity');
    const pack = manifest.packs?.[id.slice(0, 2)];
    if (!pack) return read(`blocks/${id}`);
    if (!/^[a-f0-9]{64}$/.test(pack.data) || !/^[a-f0-9]{64}$/.test(pack.index.hash))
      throw new Error('Invalid pack identity');
    let index = indexes.get(pack.index.hash);
    if (!index) {
      const bytes = read(`packs/${pack.index.hash}`);
      if (bytes.length !== pack.index.size || hash(bytes) !== pack.index.hash)
        throw new Error('Pack index checksum mismatch');
      index = JSON.parse(bytes.toString()) as Record<string, [number, number]>;
      if (!index || typeof index !== 'object' || Array.isArray(index))
        throw new Error('Invalid pack index');
      indexes.set(pack.index.hash, index);
    }
    const range = packedBlockRange(index[id]);
    const descriptor = fs.openSync(path.join(directory, 'packs', pack.data), 'r');
    try {
      if (range[0] + range[1] > fs.fstatSync(descriptor).size)
        throw new Error('Invalid packed block range');
      const bytes = Buffer.alloc(range[1]);
      let position = 0;
      while (position < bytes.length) {
        const count = fs.readSync(
          descriptor,
          bytes,
          position,
          bytes.length - position,
          range[0] + position
        );
        if (!count) throw new Error('Truncated pack');
        position += count;
      }
      return bytes;
    } finally {
      fs.closeSync(descriptor);
    }
  });
  return engine.query(request, signal);
}
