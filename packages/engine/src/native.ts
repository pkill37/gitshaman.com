import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { EngineManifest, EngineQuery, EngineResponse } from './types';

export function engineBinary(): string {
  const executable = process.platform === 'win32' ? 'gitshaman-engine.exe' : 'gitshaman-engine';
  const candidates = [
    process.env.GITSHAMAN_ENGINE,
    fileURLToPath(new URL(`./native/${executable}`, import.meta.url)),
    fileURLToPath(new URL(`../dist/${executable}`, import.meta.url)),
  ];
  const binary = candidates.find(
    (candidate): candidate is string => !!candidate && fs.existsSync(candidate)
  );
  if (!binary)
    throw new Error('Native engine is missing. Reinstall GitShaman or run npm run engine:build.');
  return binary;
}
export class NativeEngine {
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
  query(
    directory: string,
    request: EngineQuery & { vector?: number[]; vectorIndex?: string },
    signal?: AbortSignal
  ) {
    if (!request.query.trim() || request.query.length > 2000)
      throw new Error('Search requires 1–2000 characters.');
    return this.request<EngineResponse>({ op: 'query', directory, request }, signal);
  }
}
const engine = new NativeEngine();
process.once('exit', () => engine.close());
export const queryEngine = (directory: string, query: EngineQuery, signal?: AbortSignal) =>
  engine.query(directory, query, signal);
export async function buildEngine(
  input: {
    root: string;
    output: string;
    cache: string;
    signature: string;
    files: Array<{ path: string; hash: string }>;
    force?: boolean;
    workers?: number;
  },
  signal?: AbortSignal
): Promise<EngineManifest> {
  const worker = new NativeEngine();
  const abort = () => worker.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await worker.request<EngineManifest>({ op: 'build', request: input }, signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    worker.close();
  }
}
export const artifactDirectory = (generation: string) => path.join(generation, 'engine');

export async function buildVectorIndex(
  request: { input: string; output: string; dimension: number; count: number },
  signal?: AbortSignal
): Promise<{ hash: string; bytes: number; dimension: number; count: number; clusters: number }> {
  const worker = new NativeEngine();
  const abort = () => worker.close();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await worker.request({ op: 'vectors', request }, signal);
  } finally {
    signal?.removeEventListener('abort', abort);
    worker.close();
  }
}
