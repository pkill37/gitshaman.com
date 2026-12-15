import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { packedBlockRange } from './packed-blocks';
import type { EngineManifest } from './types';

export function createLocalBlockReader(directory: string, manifest: EngineManifest) {
  const indexes = new Map<string, Record<string, [number, number]>>();
  const read = (file: string) => fs.readFileSync(path.join(directory, file));
  const hash = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
  return (id: string): Buffer => {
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
  };
}
