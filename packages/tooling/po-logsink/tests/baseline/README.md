# Raw service baseline

From packages/tooling/po-logsink, using workspace Node and pnpm:

    pnpm exec vitest run tests/baseline/raw.test.ts
    PO_LOG_BENCH=smoke pnpm exec vitest run tests/baseline/benchmark.test.ts
    PO_LOG_BENCH=full pnpm exec vitest run tests/baseline/benchmark.test.ts
    PO_LOG_BENCH=backfill pnpm exec vitest run tests/baseline/benchmark.test.ts

The benchmark is skipped by default. Smoke writes 4,000 synthetic records; full writes 2 million. Allow several GiB of temporary space. Each run uses a new temporary directory, never accepts a database path and removes its files on normal exit. Run on the same machine with comparable load for comparisons.

## Correctness

fixture.ts exports baselineLogs() in insertion order. The test inserts the last two records separately and prunes one oldest row within a minute. The raw reference uses an in-memory database without rollup tables. A second in-memory database uses transactional folding and compares reports and timelines with the reference. raw.json freezes the serialized raw service outputs, not CLI or worker envelopes. The report clock is fixed at 2026-03-09T00:00:00Z. Additional timeline snapshots cover the New York DST jump and fractional offsets in Kolkata and Kathmandu. Compare against these files rather than regenerating them from a changed producer.

## Measurement

The synthetic workload uses eight services, 500 sessions and pairs of tied timestamps. Batch timing covers insertBatch including commit, not input construction or isolated lock hold time. Storage is live page bytes and WAL file size at end of ingestion, not cumulative WAL writes. Reads use the same connection after ingestion, five sequential samples per case with no warmup. Percentiles use nearest rank (p95 is the maximum of five). SQL calls count prepare and exec calls, not internal triggers or repeated execution of prepared statements. COUNT(*) is a subset of prepared SQL. These are service timings without IPC.

## Before: 2 million rows, Node v24.18.0

1,000 batches of 2,000 rows. Median / p95: 15,249 / 17,143 records per second, 131.14 / 175.76 ms per batch. Live bytes 673,652,736; WAL bytes 19,368,152. Test duration 178.502 s.

| Case                | Median ms |   p95 ms | SQL calls | COUNT(*) |
| ------------------- | --------: | -------: | --------: | -------: |
| Structured          |    14.713 |   15.205 |         2 |        1 |
| po                  |   725.980 |  744.992 |         2 |        1 |
| resources           |   174.769 |  334.319 |         2 |        1 |
| error               |    47.930 |   48.424 |         2 |        1 |
| absentterm          |     0.070 |    0.204 |         2 |        1 |
| po, missing session |   314.474 |  511.824 |         2 |        1 |
| stats               |   922.310 | 1386.041 |         1 |        1 |
| services            |    60.986 |   89.886 |         1 |        0 |
| metrics             |  5159.602 | 5712.737 |         7 |        0 |
| usage               |   239.210 |  255.236 |         1 |        0 |

## Interpreting the comparison

The recorded before run used the original unbounded search, ranking text by relevance. The updated benchmark uses the same rows, pins the end to the last fixture timestamp and exercises the new 24-hour chronological default. These are different workloads by design. Explicit relevance still needs corpus statistics. The updated run also measures lock time between successful BEGIN IMMEDIATE and COMMIT and compares clean, 10% dirty, and fully dirty coverage. A separate backfill run seeds two million legacy rows and interleaves 100-row batches. Rows in the synthetic fixture have many distinct session and service keys per bucket, so rollup cardinality and storage overhead can differ significantly from a collector with fewer active sessions.

## Rollout and rollback

The default host does not enable migration. Only after explicit approval, supply `rollups: { read: false }` on the writable storage host to install the additive schema and begin folding and recent-first backfill. Inspect `log_rollup_state` and dirty coverage, compare scoped reports against an independent raw reader, and verify write and retention budgets before enabling reads. For direct storage use `rollups: { read: true }`; the async reader accepts `readRollups: true`. Omit the reader flag to fall back to raw queries. Removing the writer option stops folding; installed triggers invalidate affected coverage. Retain the tables, raw logs and FTS index. Do not activate these options in production as part of a benchmark.

## Local rotation (opt-in)

Use `PO_LOG_BENCH=rotation pnpm exec vitest run tests/baseline/benchmark.test.ts` for a disposable two-million-event run. The test lowers the rotation threshold to 250 MB to exercise multiple files. It does not migrate the collector.

Use one `LogShardStore` owner per exclusive directory. Configure `metricsPath` separately from `po-raw-*.sqlite`. Inject the store into HTTP ingestion and give asynchronous readers the matching `rotation: { shardDirectory, metricsPath }`. Rotate between batches at 1 GB. Retire whole closed files oldest first when raw files exceed 3 GB. A single batch can overshoot the threshold. Whole-file retirement means retained history can fluctuate between approximately 2 and 3 GB, not a guaranteed 48 hours. The metrics file is outside this budget.

Normal searches read only the current head. Explicit historical searches require both bounds. Full metric buckets come from the aggregate database; partial edges and session details require retained raw evidence. Missing coverage is an error, not a zero. Attached writes use disk-backed rollback journals and FULL synchronization for cross-file atomicity. Do not enable WAL on this pair.

Do not reuse an existing collector path as a rotation directory. Before cutover, agree how to retain the legacy file and verify free space. Stop the writer before switching paths. For rollback stop the rotating writer and restore the original reader and collector configuration. Preserve the rotation directory and metrics database together; the legacy file will not contain events written after cutover.
