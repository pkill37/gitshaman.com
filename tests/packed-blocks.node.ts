import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { test } from 'node:test';
import { packEngineBlocks } from '../scripts/pack-engine-blocks';
import { createHttpBlockLoader } from '../packages/engine/src/http-blocks';
import type { EngineManifest } from '../packages/engine/src/types';

const hash = (bytes: Uint8Array) => crypto.createHash('sha256').update(bytes).digest('hex');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'packed-blocks-'));
  fs.mkdirSync(path.join(root, 'blocks'));
  const blocks = new Map<string, Buffer>();
  for (const text of ['', ...Array.from({ length: 128 }, (_, i) => `immutable block ${i}`)]) {
    const bytes = Buffer.from(text);
    const key = hash(bytes);
    blocks.set(key, bytes);
    fs.writeFileSync(path.join(root, 'blocks', key), bytes);
  }
  const manifest: EngineManifest = {
    version: 2,
    extractor: 'tree-sitter-v2.1',
    signature: 'fixture',
    documentCount: 0,
    averageLength: 0,
    languages: [],
    postings: {},
    documents: {},
    graph: {},
    stats: {
      fileCount: 0,
      symbolCount: 0,
      edgeCount: 0,
      parsedFiles: 0,
      reusedFiles: 0,
      diagnosticFiles: 0,
      durationMs: 0,
    },
  };
  return { root, blocks, manifest };
}

test('packs preserve every block, deduplicate file identities, and produce deterministic indexes', (t) => {
  const { root, blocks, manifest } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'blocks/._metadata'), 'ignored');
  const packed = packEngineBlocks(root, manifest);
  assert.equal(packed.blockCount, blocks.size);
  const expectedFiles = new Set(
    Object.values(packed.manifest.packs).flatMap((pack) => [pack.data, pack.index.hash])
  );
  assert.ok(expectedFiles.size <= 512);
  assert.deepEqual(fs.readdirSync(path.join(root, 'packs')).sort(), [...expectedFiles].sort());
  for (const [key, expected] of blocks) {
    const pack = packed.manifest.packs[key.slice(0, 2)];
    const indexBytes = fs.readFileSync(path.join(root, 'packs', pack.index.hash));
    assert.equal(hash(indexBytes), pack.index.hash);
    const [offset, size] = JSON.parse(indexBytes.toString())[key];
    const data = fs.readFileSync(path.join(root, 'packs', pack.data));
    assert.equal(hash(data), pack.data);
    assert.deepEqual(data.subarray(offset, offset + size), expected);
  }
  assert.deepEqual(packEngineBlocks(root, manifest).manifest.packs, packed.manifest.packs);
});

test('HTTP readers verify packed ranges, reuse shard indexes, and support servers ignoring Range', async (t) => {
  const { root, blocks, manifest } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packed = packEngineBlocks(root, manifest);
  const groups = new Map<string, string[]>();
  for (const key of blocks.keys())
    groups.set(key.slice(0, 2), [...(groups.get(key.slice(0, 2)) ?? []), key]);
  const pair = [...groups.values()].find((keys) => keys.length > 1)!;
  let partial = true;
  const requests: Array<{ key: string; range: string | null }> = [];
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const key = String(input).split('/').at(-1)!;
    const range = new Headers(init?.headers).get('range');
    requests.push({ key, range });
    const data = fs.readFileSync(path.join(root, 'packs', key));
    if (range && partial) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      return new Response(Uint8Array.from(data.subarray(Number(start), Number(end) + 1)), {
        status: 206,
      });
    }
    return new Response(Uint8Array.from(data));
  });
  for (partial of [true, false]) {
    requests.length = 0;
    const load = createHttpBlockLoader('https://corpus.test/engine', packed.manifest);
    for (const key of pair) assert.deepEqual(Buffer.from(await load(key)), blocks.get(key));
    const pack = packed.manifest.packs[pair[0].slice(0, 2)];
    assert.equal(requests.filter((request) => request.key === pack.index.hash).length, 1);
    assert.ok(requests.some((request) => request.range?.startsWith('bytes=')));
    assert.equal((await load(hash(Buffer.alloc(0)))).length, 0);
  }
});

test('HTTP readers retain legacy block URLs and reject corrupt packs and indexes', async (t) => {
  const { root, blocks, manifest } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packed = packEngineBlocks(root, manifest);
  const key = [...blocks.keys()].find((key) => blocks.get(key)!.length > 0)!;
  let corrupt = '';
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const file = url.split('/').at(-1)!;
    const data = fs.readFileSync(
      path.join(root, url.includes('/blocks/') ? 'blocks' : 'packs', file)
    );
    const range = new Headers(init?.headers).get('range');
    let bytes = data;
    if (range) {
      const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      bytes = Buffer.from(data.subarray(Number(start), Number(end) + 1));
    }
    if (file === corrupt) bytes = Buffer.from('corrupt');
    return new Response(Uint8Array.from(bytes), { status: range ? 206 : 200 });
  });
  assert.deepEqual(
    Buffer.from(await createHttpBlockLoader('https://corpus.test/engine', manifest)(key)),
    blocks.get(key)
  );
  const pack = packed.manifest.packs[key.slice(0, 2)];
  corrupt = pack.index.hash;
  await assert.rejects(
    createHttpBlockLoader('https://corpus.test/engine', packed.manifest)(key),
    /checksum/
  );
  corrupt = pack.data;
  await assert.rejects(
    createHttpBlockLoader('https://corpus.test/engine', packed.manifest)(key),
    /checksum|size mismatch/
  );
});

test('a server ignoring Range is streamed and cancelled after the requested block', async (t) => {
  const { root, blocks, manifest } = fixture();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packed = packEngineBlocks(root, manifest);
  const key = [...blocks.keys()].find((key) => blocks.get(key)!.length > 0)!;
  const pack = packed.manifest.packs[key.slice(0, 2)];
  const index = JSON.parse(fs.readFileSync(path.join(root, 'packs', pack.index.hash), 'utf8'));
  const [offset, size] = index[key];
  const data = fs.readFileSync(path.join(root, 'packs', pack.data));
  let cancelled = false;
  let first = true;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    if (String(input).endsWith(pack.index.hash))
      return new Response(
        Uint8Array.from(fs.readFileSync(path.join(root, 'packs', pack.index.hash)))
      );
    return new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (first) {
            first = false;
            controller.enqueue(Uint8Array.from(data.subarray(0, offset + size)));
          } else controller.enqueue(new Uint8Array(1024));
        },
        cancel() {
          cancelled = true;
        },
      })
    );
  });
  assert.deepEqual(
    Buffer.from(await createHttpBlockLoader('https://corpus.test/engine', packed.manifest)(key)),
    blocks.get(key)
  );
  assert.equal(cancelled, true);
});
