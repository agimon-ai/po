# Runtime Benchmark and Replay Methodology

[Back to Proof Library](index.md)

This document defines how Po measures runtime replay behavior, prompt-cache accounting, and compaction boundaries without conflating deterministic CI fixtures with live provider canaries.

## Separate metrics (never conflated)

`scripts/run-runtime-benchmarks.mjs` reports six distinct metrics from sanitized keyless replay fixtures (`packages/core/po-agent/tests/fixtures/replay/scenarios.json`):

1. **`requestCacheHitRate`:** Fraction of telemetry-bearing requests where `cachedInputTokens > 0`.
2. **`cachedTokenShare`:** Fraction of total input tokens served from cache (`sum(cachedInputTokens) / sum(inputTokens)`) across telemetry-bearing requests.
3. **`telemetryCoverage`:** Fraction of total turns that emitted provider usage telemetry (explicitly tracking interrupted turns that lack telemetry).
4. **`compactionForegroundDelayMs`:** Mean foreground delay during compaction checkpoint boundaries.
5. **`checkpointReuseRate`:** Fraction of compaction scenarios that reused an existing checkpoint.
6. **`contextPreservationRate`:** Fraction of concurrent live-tail messages preserved across compaction boundaries.

## Reproduction

```bash
pnpm --filter @agimon-ai/po-agent exec vitest run tests/replay/keylessReplay.test.ts --no-coverage
node scripts/run-runtime-benchmarks.mjs --json
```

## Why live provider canaries stay separate

Live provider prompt-cache behavior depends on upstream model routing, provider TTLs, and account tier. Keeping `openaiPromptCache.live.test.ts` outside deterministic PR CI prevents flaky gates and ensures Po never publishes unmeasured or non-reproducible cache hit claims.
