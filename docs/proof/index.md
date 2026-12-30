# Reproducible Proof Library

[Back to Po](../../README.md)

Every guide in this library documents a concrete Po capability with tested revision metadata, prerequisites, reproduction steps, expected vs observed output, a negative failure case, and known limitations.

- **Audited revision:** `c1d968253`

## Proof guides

1. [Standing Responsibilities](standing-responsibilities.md): durable routines, task ledgers, and restart recovery.
2. [Native Approvals](native-approvals.md): phone-first async approvals, pinned evidence digests, and disconnect survival.
3. [Context Continuity](context-continuity.md): 3-stage async compaction checkpoints, live tail, and `history.*` recovery.
4. [Assistant Diagnostics](assistant-diagnostics.md): `po-logsink` self-diagnosis and bounded recovery before escalation.
5. [Edge Execution](edge-execution.md): Cloudflare Workers and Durable Objects deployment with explicit `parityPolicy.ts` boundaries.
6. [Framework and Outback](framework-and-outback.md): Po Brain introspection, `po-scaffold`, `po-review`, and WebGL2 3D `po-template-3d`.
