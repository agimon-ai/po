# Proof: Assistant Self-Diagnosis

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `po-logsink`, Help mode read-only diagnostics

## Prerequisites

- Po workspace with `po-logsink` enabled.

## Reproduction steps

1. Trigger a bounded tool or runtime error in a session.
2. Query `logsink.status()` and `logsink.agentIssues()` from inside the session.
3. Inspect the captured failure trace via `logsink.trace()` and attempt a bounded, reversible fix.

## Expected vs observed output

- **Expected:** The assistant observes the exact captured failure, trace ID, and token metrics without asking the user to copy-paste terminal logs.
- **Observed (static code verification):** `po-logsink` exposes read-only `status`, `search`, `agentIssues`, `trace`, `stats`, `services`, and `metrics` methods scoped to the session by default.

## Negative failure case

- `po-logsink` is strictly read-only; attempting to manage or stop the collector from the session namespace is not exposed.

## Known limitations

- Diagnostic depth depends on whether the host collector is running and retaining session traces.
