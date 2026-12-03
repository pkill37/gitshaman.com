import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { analyze } from '../../packages/cli/src/analysis';
import { git, initialize, readConfig, sha256, writeJson } from '../../packages/cli/src/repository';
import { buildEngine, engineBinary } from '../../packages/engine/src/native';
import { percentile } from './metrics';

const { values } = parseArgs({
  options: {
    files: { type: 'string', default: '1000' },
    symbols: { type: 'string', default: '20' },
    repetitions: { type: 'string', default: '5' },
    workers: { type: 'string', default: '8' },
    output: { type: 'string' },
  },
});
function integer(value: string, name: string, max: number) {
  const number = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1 || number > max)
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  return number;
}
const fileCount = integer(values.files, 'files', 10000);
const symbols = integer(values.symbols, 'symbols', 100);
const repetitions = integer(values.repetitions, 'repetitions', 30);
const workers = integer(values.workers, 'workers', 16);
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-index-bench-'));
const root = path.join(temporary, 'repo');
const samples: Record<string, number[]> = {};
async function measure<T>(phase: string, operation: () => Promise<T>) {
  const start = performance.now();
  const result = await operation();
  (samples[phase] ??= []).push(performance.now() - start);
  return result;
}
try {
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  git(root, ['init', '--initial-branch=main']);
  initialize(root);
  const config = readConfig(root);
  config.analysis.enrichment = 'off';
  writeJson(path.join(root, 'gitshaman.json'), config);
  let sourceBytes = 0;
  const files = Array.from({ length: fileCount }, (_, index) => {
    const extension = ['ts', 'rs', 'py'][index % 3];
    const source = Array.from({ length: symbols }, (_, symbol) => {
      const name = `item_${index}_${symbol}`;
      const expression = symbol ? `item_${index}_${symbol - 1}()` : '42';
      if (extension === 'rs') return `pub fn ${name}() -> i32 { ${expression} }\n`;
      if (extension === 'py') return `def ${name}():\n    return ${expression}\n`;
      return `export function ${name}(): number { return ${expression}; }\n`;
    }).join('\n');
    const file = `src/module_${String(index).padStart(5, '0')}.${extension}`;
    fs.writeFileSync(path.join(root, file), source);
    sourceBytes += Buffer.byteLength(source);
    return { path: file, hash: sha256(source) };
  });
  const fingerprint = sha256(JSON.stringify(files));
  const editedFile = path.join(root, files[0].path);
  const original = fs.readFileSync(editedFile, 'utf8');
  const cache = path.join(temporary, 'cache');
  const request = (output: string) => ({
    root,
    output: path.join(temporary, output),
    cache,
    signature: fingerprint,
    files,
    workers,
  });
  for (let repeat = 0; repeat < repetitions; repeat++) {
    // Each repetition needs a new edit hash so earlier edited cache entries cannot be reused.
    const edited = `${original}\nexport function benchmark_added_${repeat}(): number { return item_0_0(); }\n`;
    const editedFiles = files.map((file, index) =>
      index ? file : { ...file, hash: sha256(edited) }
    );
    process.stderr.write(
      `Index benchmark ${repeat + 1}/${repetitions}: ${fileCount} files, ${fileCount * symbols} symbols\n`
    );
    const cold = await measure('coreCold', () =>
      buildEngine({ ...request(`cold-${repeat}`), force: true })
    );
    assert.equal(cold.stats.parsedFiles, fileCount);
    assert.equal(cold.stats.symbolCount, fileCount * symbols);
    assert.equal(cold.stats.edgeCount, fileCount * (symbols - 1));
    const warm = await measure('coreCached', () => buildEngine(request(`cached-${repeat}`)));
    assert.equal(warm.stats.parsedFiles, 0);
    assert.equal(warm.stats.reusedFiles, fileCount);
    assert.deepEqual(warm.documents, cold.documents);
    assert.deepEqual(warm.postings, cold.postings);
    assert.deepEqual(warm.graph, cold.graph);
    assert.deepEqual(warm.entities, cold.entities);
    fs.writeFileSync(editedFile, edited);
    try {
      const incremental = await measure('coreSingleEdit', () =>
        buildEngine({
          ...request(`edited-${repeat}`),
          files: editedFiles,
          signature: sha256(JSON.stringify(editedFiles)),
        })
      );
      assert.equal(incremental.stats.parsedFiles, 1);
      assert.equal(incremental.stats.reusedFiles, fileCount - 1);
      assert.equal(incremental.stats.symbolCount, fileCount * symbols + 1);
    } finally {
      fs.writeFileSync(editedFile, original);
    }

    const cli = await measure('cliCold', () => analyze(root, { noEmbed: true, force: true }));
    assert.equal(cli.engine?.stats.symbolCount, fileCount * symbols);
    const unchanged = await measure('cliUnchanged', () => analyze(root, { noEmbed: true }));
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.generation, cli.generation);
    fs.writeFileSync(editedFile, edited);
    try {
      const incremental = await measure('cliSingleEdit', () => analyze(root, { noEmbed: true }));
      assert.equal(incremental.engine?.stats.parsedFiles, 1);
      assert.equal(incremental.engine?.stats.reusedFiles, Object.keys(cli.files).length - 1);
      assert.equal(incremental.engine?.stats.symbolCount, fileCount * symbols + 1);
    } finally {
      fs.writeFileSync(editedFile, original);
    }
    // Keep each repetition's storage footprint bounded; parser caches are retained.
    for (const phase of ['cold', 'cached', 'edited'])
      fs.rmSync(path.join(temporary, `${phase}-${repeat}`), { recursive: true, force: true });
    fs.rmSync(path.join(root, '.gitshaman/generations'), { recursive: true, force: true });
  }
  const report = {
    version: 1,
    measuredAt: new Date().toISOString(),
    revision: git(process.cwd(), ['rev-parse', 'HEAD']).trim(),
    dirty: !!git(process.cwd(), ['status', '--porcelain']).trim(),
    engineSha256: sha256(fs.readFileSync(engineBinary())),
    hardware: {
      platform: process.platform,
      arch: process.arch,
      cpu: os.cpus()[0]?.model,
      logicalCpus: os.cpus().length,
      memoryBytes: os.totalmem(),
      node: process.version,
    },
    workload: {
      files: fileCount,
      symbols: fileCount * symbols,
      sourceBytes,
      fingerprint,
      languages: ['typescript', 'rust', 'python'],
      workers,
      repetitions,
    },
    methodology:
      'Release native binary; synthetic local call chains; embeddings/enrichment off; no OS cache flush. Core wall times include process startup and artifact writes. CLI times call analyze() and include source selection, snapshots, SQLite exports; exclude CLI process startup. CLI uses automatic worker count. Cached core rebuilds artifacts; unchanged CLI reuses its generation. No peak memory measurement. Repetitions are sequential; cleanup excluded.',
    timings: Object.fromEntries(
      Object.entries(samples).map(([phase, milliseconds]) => {
        const p50Ms = percentile(milliseconds, 0.5);
        return [
          phase,
          {
            p50Ms,
            p95Ms: percentile(milliseconds, 0.95),
            samplesMs: milliseconds,
            ...(phase === 'coreCold' || phase === 'cliCold'
              ? {
                  filesPerSecond: (fileCount * 1000) / p50Ms,
                  sourceMiBPerSecond: ((sourceBytes / 1024 ** 2) * 1000) / p50Ms,
                }
              : {}),
          },
        ];
      })
    ),
  };
  if (values.output) writeJson(path.resolve(values.output), report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
