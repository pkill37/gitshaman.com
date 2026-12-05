import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type { EngineManifest } from '../packages/engine/src/types';
import { isMacMetadataPath } from './corpus-runtime';

/** Combine immutable blocks into packs for publication. */
export function packEngineBlocks(
  stage: string,
  manifest: EngineManifest,
  log: (message: string) => void = () => undefined
) {
  const source = path.join(stage, 'blocks');
  const destination = path.join(stage, 'packs');
  fs.mkdirSync(destination, { recursive: true });
  const names = fs
    .readdirSync(source, { withFileTypes: true })
    .filter((entry) => !isMacMetadataPath(entry.name))
    .map((entry) => {
      if (!entry.isFile() || !/^[a-f0-9]{64}$/.test(entry.name))
        throw new Error(`Invalid engine block: ${entry.name}`);
      return entry.name;
    })
    .sort();
  const packs: NonNullable<EngineManifest['packs']> = {};
  const packFiles = new Set<string>();
  let processed = 0;
  let lastProgress = Date.now();
  for (let begin = 0; begin < names.length;) {
    const prefix = names[begin].slice(0, 2);
    const temporary = path.join(destination, `${prefix}.tmp`);
    const descriptor = fs.openSync(temporary, 'w');
    const digest = crypto.createHash('sha256');
    const index: Record<string, [number, number]> = {};
    let offset = 0;
    try {
      while (begin < names.length && names[begin].startsWith(prefix)) {
        const hash = names[begin++];
        const bytes = fs.readFileSync(path.join(source, hash));
        let written = 0;
        while (written < bytes.length) {
          const count = fs.writeSync(descriptor, bytes, written, bytes.length - written);
          if (!count) throw new Error('Engine pack write made no progress.');
          written += count;
        }
        digest.update(bytes);
        index[hash] = [offset, bytes.length];
        offset += bytes.length;
        processed++;
        if (Date.now() - lastProgress >= 1000) {
          log(`Packing: ${processed}/${names.length} blocks`);
          lastProgress = Date.now();
        }
      }
    } finally {
      fs.closeSync(descriptor);
    }
    const data = digest.digest('hex');
    fs.renameSync(temporary, path.join(destination, data));
    const indexBytes = Buffer.from(JSON.stringify(index));
    const hash = crypto.createHash('sha256').update(indexBytes).digest('hex');
    fs.writeFileSync(path.join(destination, hash), indexBytes);
    packs[prefix] = { data, index: { hash, size: indexBytes.length } };
    packFiles.add(data);
    packFiles.add(hash);
  }
  log(`Packed ${names.length} blocks into ${packFiles.size} files`);
  return {
    manifest: { ...manifest, version: 3 as const, packs },
    blockCount: names.length,
  };
}
