import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { buildVectorIndex } from '../../engine/src/native';
import { STATE, sha256, type Config } from './repository';
import { embeddingRequest, embeddingSignature, validateVectors } from './embeddings';
export interface VectorPointer {
  version: 2;
  hash: string;
  signature: string;
  dimension: number;
  count: number;
  clusters: number;
  bytes: number;
}
export function vectorPointer(directory: string): VectorPointer {
  const value = JSON.parse(
    fs.readFileSync(path.join(directory, 'engine', 'vector-current.json'), 'utf8')
  ) as VectorPointer;
  if (
    value.version !== 2 ||
    !/^[a-f0-9]{64}$/.test(value.hash) ||
    !/^[a-f0-9]{64}$/.test(value.signature) ||
    !Number.isSafeInteger(value.dimension) ||
    value.dimension < 1 ||
    value.dimension > 65536 ||
    !Number.isSafeInteger(value.count) ||
    value.count < 1
  )
    throw new Error('Invalid vector index metadata. Run gitshaman embed.');
  return value;
}
export async function embedNativeGeneration(
  root: string,
  directory: string,
  config: Config,
  signal?: AbortSignal
) {
  const id = crypto.randomUUID();
  const raw = path.join(directory, `vectors-${id}.raw`);
  const output = path.join(directory, `vectors-${id}.bin`);
  const retrieval = new Database(path.join(directory, 'retrieval.sqlite'), { readonly: true });
  const cache = new Database(path.join(root, STATE, 'embedding-cache.sqlite'));
  cache.exec(
    'CREATE TABLE IF NOT EXISTS Embeddings(Signature TEXT NOT NULL,Hash TEXT NOT NULL,Vector TEXT NOT NULL,PRIMARY KEY(Signature,Hash));'
  );
  const signature = embeddingSignature(config);
  let dimension: number | undefined;
  let reused = 0;
  let count = 0;
  let cursor = 0;
  let descriptor: number | undefined = fs.openSync(raw, 'wx');
  const select = retrieval.prepare(
    'SELECT c.Id,c.Hash,c.Content,i.StableId FROM Chunks c JOIN ChunkIds i ON i.ChunkId=c.Id WHERE c.Id>? ORDER BY c.Id LIMIT 16'
  );
  const lookup = cache.prepare('SELECT Vector FROM Embeddings WHERE Signature=? AND Hash=?');
  const put = cache.prepare('INSERT OR REPLACE INTO Embeddings VALUES(?,?,?)');
  try {
    for (;;) {
      signal?.throwIfAborted();
      const rows = select.all(cursor);
      if (!rows.length) break;
      const vectors = new Map<number, number[]>();
      const missing: typeof rows = [];
      for (const row of rows) {
        const hit = lookup.get(signature, row.Hash);
        if (!hit) {
          missing.push(row);
          continue;
        }
        const [vector] = validateVectors([JSON.parse(String(hit.Vector))], 1, dimension);
        dimension ??= vector.length;
        vectors.set(Number(row.Id), vector);
        reused++;
      }
      if (missing.length) {
        const embedded = validateVectors(
          await embeddingRequest(
            config,
            missing.map((row) => String(row.Content)),
            signal
          ),
          missing.length,
          dimension
        );
        dimension ??= embedded[0].length;
        missing.forEach((row, index) => {
          vectors.set(Number(row.Id), embedded[index]);
          put.run(signature, row.Hash, JSON.stringify(embedded[index]));
        });
      }
      for (const row of rows) {
        const vector = vectors.get(Number(row.Id))!;
        if (!/^[a-f0-9]{64}$/.test(String(row.StableId)))
          throw new Error('Invalid chunk identity.');
        const bytes = Buffer.alloc(32 + vector.length * 4);
        Buffer.from(String(row.StableId), 'hex').copy(bytes);
        vector.forEach((value, index) => bytes.writeFloatLE(value, 32 + index * 4));
        fs.writeSync(descriptor!, bytes);
        cursor = Number(row.Id);
        count++;
      }
    }
    fs.closeSync(descriptor);
    descriptor = undefined;
    if (!count || !dimension) throw new Error('No source chunks to embed.');
    const index = await buildVectorIndex({ input: raw, output, dimension, count }, signal);
    signal?.throwIfAborted();
    const final = path.join(directory, 'engine', `vectors-${index.hash}.bin`);
    fs.renameSync(output, final);
    const pointer: VectorPointer = { version: 2, ...index, signature };
    const pointerPath = path.join(directory, 'engine', `vector-${id}.json`);
    fs.writeFileSync(pointerPath, JSON.stringify(pointer));
    fs.renameSync(pointerPath, path.join(directory, 'engine', 'vector-current.json'));
    return { chunks: count, reused, dimension, bytes: index.bytes, clusters: index.clusters };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    retrieval.close();
    cache.close();
    for (const file of [raw, output]) fs.rmSync(file, { force: true });
  }
}
export function verifyVectorIndex(
  directory: string,
  config: Config,
  expectedCount: number
): VectorPointer | null {
  const pointerPath = path.join(directory, 'engine', 'vector-current.json');
  if (!fs.existsSync(pointerPath)) return null;
  const pointer = vectorPointer(directory);
  if (pointer.signature !== embeddingSignature(config) || pointer.count !== expectedCount)
    throw new Error('Embeddings are incompatible or incomplete. Run gitshaman embed.');
  const bytes = fs.readFileSync(path.join(directory, 'engine', `vectors-${pointer.hash}.bin`));
  if (
    bytes.length !== pointer.bytes ||
    sha256(bytes) !== pointer.hash ||
    bytes.subarray(0, 4).toString() !== 'GSV2' ||
    bytes.readUInt32LE(4) !== pointer.dimension ||
    bytes.readUInt32LE(8) !== pointer.count
  )
    throw new Error('Vector index integrity check failed. Run gitshaman embed.');
  return pointer;
}
