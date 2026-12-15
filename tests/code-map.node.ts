import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packEngineBlocks } from '../scripts/pack-engine-blocks';
import { buildCodeMap } from '../scripts/build-code-map';
import type { EngineManifest } from '../packages/engine/src/types';
import type { CodeMapChunk, CodeMapManifest } from '../src/lib/code-map-data';

test('precomputed map retains positions and cross-chunk relationships', () => {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'code-map-'));
  try {
    fs.mkdirSync(path.join(stage, 'blocks'));
    const docs = Array.from({ length: 205 }, (_, i) => ({
      id: String(i),
      name: `symbol${i}`,
      qualifiedName: `symbol${i}`,
      kind: 'function',
      path: `src/${String(i).padStart(3, '0')}.ts`,
      startLine: 1,
      signature: '',
      scope: '',
      parentId: null,
    }));
    const calls = [{ source: '0', target: '204', path: 'src/000.ts', line: 1, evidence: 'call' }];
    const writeBlock = (value: unknown) => {
      const bytes = JSON.stringify(value);
      const hash = createHash('sha256').update(bytes).digest('hex');
      fs.writeFileSync(path.join(stage, 'blocks', hash), bytes);
      return { hash, size: Buffer.byteLength(bytes) };
    };
    const documents = writeBlock(docs);
    const graph = writeBlock(calls);
    const manifest = {
      version: 2,
      signature: 'snapshot',
      documents: { a: documents },
      graph: { a: graph },
    } as unknown as EngineManifest;
    buildCodeMap(stage, manifest);
    const map = JSON.parse(
      fs.readFileSync(path.join(stage, 'code-map/manifest.json'), 'utf8')
    ) as CodeMapManifest;
    assert.equal(map.version, 2);
    assert.equal(map.signature, 'snapshot');
    assert.equal(map.chunks.length, 2);
    const chunks = map.chunks.map(
      ({ file }) =>
        JSON.parse(fs.readFileSync(path.join(stage, 'code-map', file), 'utf8')) as CodeMapChunk
    );
    assert.equal(chunks.flatMap((chunk) => chunk.nodes).length, 205);
    assert.equal(chunks.flatMap((chunk) => chunk.edges).length, 1);
    assert.deepEqual(chunks[0].neighbors['0'], [{ id: '204', file: '1.json' }]);
    assert.deepEqual(chunks[1].neighbors['204'], [{ id: '0', file: '0.json' }]);
    assert.ok(map.chunks[0].paths.includes('src/000.ts'));
    assert.ok(map.chunks[1].bounds.right > map.chunks[1].bounds.left);
    const engine = path.join(stage, 'repo', 'engine');
    fs.mkdirSync(engine, { recursive: true });
    const packed = packEngineBlocks(stage, manifest).manifest;
    fs.renameSync(path.join(stage, 'packs'), path.join(engine, 'packs'));
    fs.writeFileSync(path.join(engine, 'manifest.json'), JSON.stringify(packed));
    const run = () =>
      spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          fileURLToPath(new URL('../scripts/corpus-map.ts', import.meta.url)),
          stage,
        ],
        { encoding: 'utf8' }
      );
    const first = run();
    assert.equal(first.status, 0, first.stderr);
    const generated = path.join(engine, 'code-map');
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(generated, 'manifest.json'), 'utf8')),
      map
    );
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(generated, '0.json'), 'utf8')),
      chunks[0]
    );
    fs.writeFileSync(path.join(generated, 'stale.json'), '{}');
    assert.equal(run().status, 0);
    assert.equal(fs.existsSync(path.join(generated, 'stale.json')), false);
    const before = fs.readFileSync(path.join(generated, 'manifest.json'), 'utf8');
    fs.rmSync(path.join(engine, 'packs'), { recursive: true });
    assert.equal(run().status, 1);
    assert.equal(fs.readFileSync(path.join(generated, 'manifest.json'), 'utf8'), before);
    assert.equal(
      fs.readdirSync(engine).some((name) => name.startsWith('.code-map-')),
      false
    );
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
});
