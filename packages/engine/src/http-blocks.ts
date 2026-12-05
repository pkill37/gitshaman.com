import { packedBlockRange } from './packed-blocks';
import type { EngineManifest } from './types';

export async function digest(bytes: Uint8Array): Promise<string> {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)),
    (value) => value.toString(16).padStart(2, '0')
  ).join('');
}

async function readWindow(response: Response, offset: number, size: number) {
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Index block size mismatch.');
  const result = new Uint8Array(size);
  let position = 0;
  let copied = 0;
  try {
    while (copied < size) {
      const { value, done } = await reader.read();
      if (done) throw new Error('Index block size mismatch.');
      const start = Math.max(0, offset - position);
      const count = Math.min(value.length - start, size - copied);
      if (count > 0) {
        result.set(value.subarray(start, start + count), copied);
        copied += count;
      }
      position += value.length;
    }
    return result;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

/** Load legacy blocks or verified byte ranges from immutable corpus packs. */
export function createHttpBlockLoader(base: string, manifest: EngineManifest) {
  const indexes = new Map<string, Record<string, [number, number]>>();
  return async (hash: string, signal?: AbortSignal): Promise<Uint8Array> => {
    signal?.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('Invalid block identity.');
    const cacheKey = `${base}/blocks/${hash}`;
    let cache: Cache | undefined;
    let hit: Response | undefined;
    try {
      cache = await caches.open('gitshaman-engine-blocks-v2');
      hit = await cache.match(cacheKey);
    } catch {
      /* Optional storage. */
    }
    if (hit) {
      const bytes = new Uint8Array(await hit.arrayBuffer());
      if ((await digest(bytes)) !== hash) throw new Error('Index block checksum mismatch.');
      return bytes;
    }
    const pack = manifest.packs?.[hash.slice(0, 2)];
    let bytes: Uint8Array<ArrayBuffer>;
    if (pack) {
      if (
        !/^[a-f0-9]{64}$/.test(pack.data) ||
        !/^[a-f0-9]{64}$/.test(pack.index.hash) ||
        !Number.isSafeInteger(pack.index.size) ||
        pack.index.size < 0
      )
        throw new Error('Invalid pack identity.');
      let index = indexes.get(pack.index.hash);
      if (!index) {
        const response = await fetch(`${base}/packs/${pack.index.hash}`, { signal });
        if (!response.ok) throw new Error(`Pack index unavailable (${response.status})`);
        const data = new Uint8Array(await response.arrayBuffer());
        if (data.length !== pack.index.size || (await digest(data)) !== pack.index.hash)
          throw new Error('Pack index checksum mismatch.');
        index = JSON.parse(new TextDecoder().decode(data)) as Record<string, [number, number]>;
        if (!index || typeof index !== 'object' || Array.isArray(index))
          throw new Error('Invalid pack index.');
        if (indexes.size >= 16) indexes.clear();
        indexes.set(pack.index.hash, index);
      }
      const range = packedBlockRange(index[hash]);
      if (range[1] === 0) bytes = new Uint8Array();
      else {
        const response = await fetch(`${base}/packs/${pack.data}`, {
          signal,
          headers: { Range: `bytes=${range[0]}-${range[0] + range[1] - 1}` },
        });
        if (response.status !== 200 && response.status !== 206)
          throw new Error(`Index pack unavailable (${response.status})`);
        // Local static servers may ignore Range; R2 supports partial responses.
        bytes =
          response.status === 206
            ? new Uint8Array(await response.arrayBuffer())
            : await readWindow(response, range[0], range[1]);
        if (bytes.length !== range[1]) throw new Error('Index block size mismatch.');
      }
    } else {
      const response = await fetch(cacheKey, { signal });
      if (!response.ok) throw new Error(`Index block unavailable (${response.status})`);
      bytes = new Uint8Array(await response.arrayBuffer());
    }
    if ((await digest(bytes)) !== hash) throw new Error('Index block checksum mismatch.');
    try {
      await cache?.put(cacheKey, new Response(bytes));
    } catch {
      /* Optional storage. */
    }
    return bytes;
  };
}
