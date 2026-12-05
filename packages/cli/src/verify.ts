import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { CODE_INDEX_VERSION } from '../../../src/lib/code-index';
import { readJson, sha256, safeRelative } from './repository';
import { currentGeneration } from './analysis';
import type { EngineManifest, EngineDocument, BlockReference } from '../../engine/src/types';

function verifyEngine(directory: string, signature: string): number {
  const engine = path.join(directory, 'engine');
  const manifest = readJson<EngineManifest>(path.join(engine, 'manifest.json'));
  if (
    manifest.version !== 2 ||
    manifest.extractor !== 'tree-sitter-v2.1' ||
    manifest.signature !== signature
  )
    throw new Error('Native index metadata does not match the snapshot. Run analyze --force.');
  const seen = new Set<string>();
  const check = (reference: BlockReference): Buffer => {
    if (
      !reference ||
      !/^[a-f0-9]{64}$/.test(reference.hash) ||
      !Number.isSafeInteger(reference.size) ||
      reference.size < 0
    )
      throw new Error('Invalid native block reference.');
    const bytes = fs.readFileSync(path.join(engine, 'blocks', reference.hash));
    if (bytes.length !== reference.size || sha256(bytes) !== reference.hash)
      throw new Error('Native index block integrity check failed. Run analyze --force.');
    seen.add(reference.hash);
    return bytes;
  };
  if (manifest.entities) check(manifest.entities);
  if (manifest.records) check(manifest.records);
  for (const refs of [manifest.postings, manifest.graph])
    for (const reference of Object.values(refs)) check(reference);
  for (const reference of Object.values(manifest.documents)) {
    const docs = JSON.parse(check(reference).toString('utf8')) as EngineDocument[];
    for (const doc of docs)
      if (!seen.has(doc.contentHash))
        check({ hash: doc.contentHash, size: doc.endByte - doc.startByte });
  }
  return seen.size;
}

export function verify(root: string, dist: string): Record<string, unknown> {
  const manifestPath = path.join(dist, 'integrity.json');
  if (!fs.existsSync(manifestPath))
    throw new Error('Package integrity manifest is missing. Rebuild or reinstall the CLI.');
  const manifest = readJson<Record<string, string>>(manifestPath);
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    !Object.keys(manifest).length
  )
    throw new Error('Package integrity manifest is invalid. Rebuild or reinstall the CLI.');
  for (const [file, hash] of Object.entries(manifest)) {
    let valid = false;
    try {
      valid =
        safeRelative(file) &&
        typeof hash === 'string' &&
        /^[a-f0-9]{64}$/.test(hash) &&
        fs.realpathSync(path.join(dist, file)).startsWith(`${fs.realpathSync(dist)}${path.sep}`) &&
        sha256(fs.readFileSync(path.join(dist, file))) === hash;
    } catch {
      /* Missing or unreadable assets fail verification. */
    }
    if (!valid) throw new Error(`Packaged asset integrity check failed: ${file}`);
  }
  const { directory, snapshot } = currentGeneration(root);
  const nativeBlocks = snapshot.version === 2 ? verifyEngine(directory, snapshot.signature) : 0;
  const index = new Database(path.join(directory, 'code-index.sqlite'), { readonly: true });
  let retrieval: InstanceType<typeof Database> | undefined;
  try {
    if (snapshot.version === 1)
      retrieval = new Database(path.join(directory, 'retrieval.sqlite'), { readonly: true });
    for (const db of retrieval ? [index, retrieval] : [index])
      if (db.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
        throw new Error('SQLite integrity check failed. Run analyze --force.');
    const metadata = index.prepare('SELECT Version, BuildSignature FROM Metadata').get();
    if (metadata?.Version !== CODE_INDEX_VERSION || metadata.BuildSignature !== snapshot.signature)
      throw new Error('Index metadata does not match the snapshot. Run analyze --force.');
    return {
      ok: true,
      assets: Object.keys(manifest).length,
      indexVersion: CODE_INDEX_VERSION,
      nativeBlocks,
    };
  } finally {
    index.close();
    retrieval?.close();
  }
}
