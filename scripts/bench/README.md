# Engine benchmarks

## Indexing throughput

Build with `npm run cli:build`, then run the standalone indexing workload:

```sh
npm run bench:indexer -- --files 1000 --symbols 20 --repetitions 5 --output .cache/bench/indexer.json
```

This generates an isolated, deterministic corpus split across TypeScript, Rust, and Python.
Each file contains the requested number of functions and local call edges. The benchmark verifies
symbol and edge counts, cache reuse, and cached artifact equality before accepting timings.
It never edits an existing repository. Temporary sources and indexes are removed on completion.

The JSON report records raw samples, p50/p95 wall times, cold files/second and MiB/second,
workload fingerprint, engine binary hash, revision, and hardware. Phases are:

| Phase            | Work measured                                                                 |
| ---------------- | ----------------------------------------------------------------------------- |
| `coreCold`       | Forced native parse and index build, including engine process startup         |
| `coreCached`     | Native build reusing every parsed file; writes new index artifacts            |
| `coreSingleEdit` | Native rebuild after adding one function; parses exactly one file             |
| `cliCold`        | Forced CLI analysis including source selection, snapshots, and SQLite exports |
| `cliUnchanged`   | CLI analysis reusing the existing generation                                  |
| `cliSingleEdit`  | Complete CLI analysis after adding one function                               |

`--workers 1` through `--workers 16` controls native core phases; CLI phases use the normal
automatic worker count. CLI timings call `analyze()` directly and exclude Node/CLI startup.
Embeddings and compiler enrichment are disabled. OS caches are not flushed, peak memory is
unmeasured, and this synthetic workload does not predict every real repository's throughput.
Use larger workloads and more repetitions for stable comparisons; five samples give a coarse p95.

## Retrieval quality and latency

Build first with `npm run cli:build`, then run:

```sh
node --import tsx scripts/bench/run.ts --repetitions 20 --output .cache/bench/fixture.json
node --import tsx scripts/bench/run.ts --repo /path/to/cjson --name cjson --output .cache/bench/cjson.json
```

External repositories must be pinned to the refs in corpus.json and initialized with `gitshaman
init`; set `analysis.enrichment` to `off` for structural comparisons. The default run creates and
cleans an isolated fixture. Single-file incremental timing uses a separate source snapshot and
reuses the parser cache; it does not edit the original worktree. `incrementalCoreMs` measures the
native core build, while `coldIndexMs` includes CLI snapshot and compatibility export overhead.

Reports include native/WASM binary and Cargo.lock hashes, hardware, source revision/fingerprint,
judgments version/hash, configuration,
forced parse time, unchanged analysis, incremental parse reuse, immutable block size, compatibility
size, first MCP answer and warm p50/p95, nDCG@10, and raw answers. Warm samples exclude the first
answer. OS disk caches are not flushed. Peak memory is currently unmeasured and stated as such.

Judgments are a small development oracle, not a comprehensive relevance dataset. Version 2 fixes
an incomplete fixture judgment: all three implementations of the ambiguous `authenticate` and
`validate_token` symbols are relevant. Scores from different judgment versions are not comparable.
Independent expanded judgments and per-language edge precision/recall are required for release.

For an Eulix run, build the pinned revision f9006ea (v0.9.0) from corpus.json. In that checkout's
configuration, select EHNAS with embeddings and model answering disabled. Run `eulix analyze`
inside the identical source corpus first, then:

```sh
node --import tsx scripts/bench/run.ts --repo /path/to/cjson --name cjson \
  --baseline-executable /absolute/path/to/eulix --output .cache/bench/cjson-paired.json
```

The adapter uses the pinned [MCP interface](https://github.com/Nurysso/eulix/blob/f9006ea/eulix-cli/internal/mcp/README.md):
`mcp --repo`, `query`, `known_symbols` and `include_cot=false`. GitShaman's token budget is 2048;
the pinned Eulix tool does not advertise a matching budget argument, so compare retained source
and token counts before interpreting latency. Baseline text responses are saved without guessing
relevance grades. The adapter times retrieval only; baseline index time, memory and quality need
separate verified measurements. No Eulix executable was available for the local fixture run.

`--baseline report.json` computes metric ratios only for the same source fingerprint, hardware,
mode and judgment hash. Targets are recorded separately from outcomes. No competitive claim is
supported until the expanded, matched corpus runs meet every target.
