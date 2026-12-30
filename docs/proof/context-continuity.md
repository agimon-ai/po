# Proof: Context Continuity and Compaction

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `po-autocompact`, `history.*`, `po-runner` output bounding

## Prerequisites

- Po workspace with `po-autocompact` and `history` namespaces enabled.

## Reproduction steps

1. Run a multi-step session with subagent runs and long command outputs until compaction triggers.
2. Inspect compaction checkpoints via `autocompact.status()` and `autocompact.list()`.
3. Recover an earlier subagent result or compacted turn via `history.subagents({ scope: "compacted" })` and `history.read({ entryId })`.

## Expected vs observed output

- **Expected:** Compaction summarizes older turns into durable checkpoints while preserving tagged subagent/plan history for on-demand `history.read()` retrieval.
- **Observed (static code + replay test verification):** `po-autocompact` writes checkpoints and `history.*` retrieves compacted entries by `entryId`.

## Negative failure case

- Requesting a non-existent `entryId` from `history.read()` returns a structured not-found error rather than silently hallucinating context.

## Known limitations

- Po does **not** claim "zero-stall" or "lossless infinite context" compaction: `packages/core/po-agent/src/services/harness/generation.ts` retains blocking fallback and commit boundaries.
