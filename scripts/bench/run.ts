import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { analyze, currentGeneration } from '../../packages/cli/src/analysis';
import { git, initialize, readConfig, writeJson, sha256 } from '../../packages/cli/src/repository';
import { buildEngine } from '../../packages/engine/src/native';
import { percentile, ndcg, compareReport } from './metrics';

const { values } = parseArgs({
  options: {
    repo: { type: 'string' },
    name: { type: 'string' },
    output: { type: 'string' },
    baseline: { type: 'string' },
    'baseline-executable': { type: 'string' },
    repetitions: { type: 'string' },
  },
});
const corpus = JSON.parse(fs.readFileSync('scripts/bench/corpus.json', 'utf8'));
const queries = JSON.parse(fs.readFileSync('scripts/bench/queries.json', 'utf8')).queries as Array<{
  repository: string;
  category: string;
  query: string;
  anchors?: string[];
  relevant: Array<{ path: string; name: string; grade: number }>;
}>;
const temporary = !values.repo;
const root = values.repo
  ? fs.realpathSync(values.repo)
  : fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-bench-'));
if (temporary) {
  git(root, ['init', '--initial-branch=main']);
  git(root, ['config', 'user.email', 'benchmark@example.invalid']);
  git(root, ['config', 'user.name', 'Benchmark']);
  fs.cpSync('tests/fixtures/engine', root, { recursive: true });
  initialize(root);
  const config = readConfig(root);
  config.analysis.enrichment = 'off';
  writeJson(path.join(root, 'gitshaman.json'), config);
  git(root, ['add', '.']);
  git(root, ['commit', '-m', 'Pinned benchmark fixture']);
}
const name = values.name ?? 'fixture';
const repetitions = Number(values.repetitions ?? 10);
if (!Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 1000)
  throw new Error('repetitions must be 1–1000');
const selected = queries.filter((query) => query.repository === name);
if (!selected.length)
  throw new Error(`No judgments for ${name}; add independent judgments before benchmarking.`);
class Mcp {
  private id = 0;
  private pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private child;
  private stderr = '';
  constructor(command: string, args: string[]) {
    this.child = spawn(command, args, { stdio: 'pipe' });
    this.child.stderr.on('data', (bytes) => {
      this.stderr = (this.stderr + String(bytes)).slice(-4000);
    });
    createInterface({ input: this.child.stdout }).on('line', (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      const next = this.pending.get(message.id);
      if (!next) return;
      this.pending.delete(message.id);
      if (message.error) next.reject(new Error(JSON.stringify(message.error)));
      else next.resolve(message.result);
    });
    this.child.on('exit', () => {
      for (const next of this.pending.values())
        next.reject(new Error(`MCP process exited: ${this.stderr}`));
      this.pending.clear();
    });
  }
  async call(method: string, params: unknown) {
    const id = ++this.id;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  notify(method: string) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
  }
  close() {
    this.child.kill();
  }
}
async function measure(client: Mcp, toolName: string, baseline = false) {
  const startup = performance.now();
  await client.call('initialize', {
    protocolVersion: '2025-11-25',
    capabilities: {},
    clientInfo: { name: 'gitshaman-benchmark', version: '1' },
  });
  client.notify('notifications/initialized');
  const times: number[] = [];
  const answers = [];
  let firstAnswerMs = 0;
  for (let repeat = 0; repeat < repetitions; repeat++)
    for (const query of selected) {
      const start = performance.now();
      const answer = (await client.call('tools/call', {
        name: toolName,
        arguments: {
          query: query.query,
          ...(baseline
            ? { known_symbols: query.anchors, include_cot: false }
            : { anchors: query.anchors, maxTokens: 2048 }),
        },
      })) as {
        isError?: boolean;
        structuredContent?: { results?: Array<{ path: string; name: string }> };
        content?: Array<{ text?: string }>;
      };
      if (answer.isError) throw new Error(JSON.stringify(answer));
      if (!firstAnswerMs) firstAnswerMs = performance.now() - startup;
      else times.push(performance.now() - start);
      if (repeat === 0) {
        let result = answer.structuredContent;
        try {
          result ??= JSON.parse(answer.content?.[0]?.text ?? '{}');
        } catch {
          /* Baseline text is retained for independent judgment instead of guessing grades. */
        }
        const hits = result?.results;
        const grades = hits
          ?.slice(0, 10)
          .map(
            (hit) =>
              query.relevant.find(
                (item) =>
                  hit.path === item.path &&
                  (hit.name === item.name || hit.name.endsWith(`::${item.name}`))
              )?.grade ?? 0
          );
        answers.push({
          query: query.query,
          category: query.category,
          ndcg10: grades
            ? query.relevant.length
              ? ndcg(
                  grades,
                  query.relevant.map((item) => item.grade)
                )
              : hits!.length
                ? 0
                : 1
            : null,
          raw: answer,
        });
      }
    }
  const grades = answers.flatMap((answer) => (answer.ndcg10 === null ? [] : [answer.ndcg10]));
  return {
    firstAnswerMs,
    warmP50Ms: percentile(times, 0.5),
    warmP95Ms: percentile(times, 0.95),
    ndcg10: grades.length ? grades.reduce((sum, value) => sum + value, 0) / grades.length : null,
    samples: times.length,
    answers,
  };
}
function directoryBytes(directory: string): number {
  return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, entry) => {
    const file = path.join(directory, entry.name);
    return total + (entry.isDirectory() ? directoryBytes(file) : fs.statSync(file).size);
  }, 0);
}
const clients: Mcp[] = [];
const incrementalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitshaman-bench-edit-'));

try {
  const started = performance.now();
  const cold = await analyze(root, { force: true });
  const coldIndexMs = performance.now() - started;
  const warmStarted = performance.now();
  await analyze(root);
  const unchangedMs = performance.now() - warmStarted;
  const client = new Mcp(process.execPath, [
    path.resolve('packages/cli/dist/cli.js'),
    'mcp',
    '--repo',
    root,
  ]);
  clients.push(client);
  const local = await measure(client, 'query');
  const { directory } = currentGeneration(root);
  const immutableEngineBytes =
    directoryBytes(path.join(directory, 'engine/blocks')) +
    fs.statSync(path.join(directory, 'engine/manifest.json')).size;
  // Apply the same reproducible one-file edit to an isolated source snapshot.
  const editPath = Object.keys(cold.files).find((file) =>
    /\.(c|cpp|rs|go|js|ts|java|php|py)$/.test(file)
  );
  let incrementalCoreMs: number | null = null;
  let incrementalStats: unknown = null;
  if (editPath) {
    const isolatedSource = path.join(incrementalRoot, 'source');
    fs.cpSync(path.join(directory, 'source'), isolatedSource, { recursive: true });
    fs.appendFileSync(
      path.join(isolatedSource, editPath),
      editPath.endsWith('.py') ? '\n# benchmark edit\n' : '\n// benchmark edit\n'
    );
    const edited = {
      ...cold.files,
      [editPath]: sha256(fs.readFileSync(path.join(isolatedSource, editPath))),
    };
    const editStart = performance.now();
    const incremental = await buildEngine({
      root: isolatedSource,
      output: path.join(incrementalRoot, 'engine'),
      cache: path.join(root, '.gitshaman/cache/parser'),
      signature: sha256(JSON.stringify(edited)),
      files: Object.entries(edited).map(([path, hash]) => ({ path, hash })),
    });
    incrementalCoreMs = performance.now() - editStart;
    incrementalStats = incremental.stats;
  }

  const files = cold.files;
  const revision = git(root, ['rev-parse', 'HEAD']).trim();
  const fingerprint = sha256(JSON.stringify(files));
  const report: { [key: string]: unknown } = {
    version: 1,
    createdAt: new Date().toISOString(),
    runtime: {
      nativeSha256: sha256(
        fs.readFileSync(
          path.resolve(
            'packages/cli/dist/native',
            process.platform === 'win32' ? 'gitshaman-engine.exe' : 'gitshaman-engine'
          )
        )
      ),
      wasmSha256: sha256(fs.readFileSync('packages/engine/dist/engine.wasm')),
      lockSha256: sha256(fs.readFileSync('Cargo.lock')),
    },
    hardware: {
      platform: process.platform,
      architecture: process.arch,
      cpu: os.cpus()[0]?.model,
      cpuCount: os.availableParallelism(),
      memoryBytes: os.totalmem(),
      node: process.version,
    },
    repository: { name, revision, fingerprint, files: Object.keys(files).length },
    configuration: {
      mode: 'structural',
      compilerEnrichment: readConfig(root).analysis.enrichment,
      repetitions,
      cache: 'forced cold parse followed by warm query process',
    },
    metrics: {
      coldIndexMs,
      unchangedMs,
      incrementalCoreMs,
      immutableEngineBytes,
      compatibilityBytes:
        fs.statSync(path.join(directory, 'code-index.sqlite')).size +
        fs.statSync(path.join(directory, 'retrieval.sqlite')).size,
      firstAnswerMs: local.firstAnswerMs,
      warmP50Ms: local.warmP50Ms,
      warmP95Ms: local.warmP95Ms,
      ndcg10: local.ndcg10,
    },
    analysis: cold.engine,
    incremental: { path: editPath, edit: 'append comment', stats: incrementalStats },
    memory: { status: 'not measured; no peak-memory comparison is available' },
    answers: local.answers,
    targets: corpus.targets,
    judgments: {
      version: JSON.parse(fs.readFileSync('scripts/bench/queries.json', 'utf8')).version,
      hash: sha256(fs.readFileSync('scripts/bench/queries.json')),
    },
    claims:
      'No competitive claim is made without a matching baseline run and independent judgments.',
  };
  if (values['baseline-executable']) {
    const baseline = new Mcp(values['baseline-executable'], ['mcp', '--repo', root]);
    clients.push(baseline);
    report.baseline = {
      engine: 'ehnas',
      expectedRevision: corpus.baseline.revision,
      ...(await measure(baseline, 'query', true)),
    };
  }
  if (values.baseline) {
    const baseline = JSON.parse(fs.readFileSync(values.baseline, 'utf8'));
    if (
      baseline.repository.fingerprint !== fingerprint ||
      JSON.stringify(baseline.hardware) !== JSON.stringify(report.hardware) ||
      baseline.judgments?.hash !== (report.judgments as { hash: string }).hash ||
      baseline.configuration?.mode !== 'structural' ||
      baseline.configuration?.compilerEnrichment !== readConfig(root).analysis.enrichment
    )
      throw new Error('Baseline repository or hardware does not match.');
    report.comparison = compareReport(report.metrics as Record<string, number>, baseline.metrics);
  }
  const output = values.output ?? path.resolve('.cache/bench', `${name}.json`);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
  console.log(
    JSON.stringify(
      { output, metrics: report.metrics, snapshot: currentGeneration(root).snapshot.signature },
      null,
      2
    )
  );
} finally {
  for (const client of clients) client.close();
  fs.rmSync(incrementalRoot, { recursive: true, force: true });
  if (temporary) fs.rmSync(root, { recursive: true, force: true });
}
