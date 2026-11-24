# Retrieval benchmark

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
