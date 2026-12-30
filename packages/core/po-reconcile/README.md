# @agimon-ai/po-reconcile

Use a `Reconciler` to check whether a proposed operation still applies after concurrent work. Keep one instance per resource scope. Observations from another instance do not identify the same versions, even when the content matches.

1. Call `observe` with resource names and their content fingerprints. Keep the returned observation as the proposal's base.
2. Declare which resources the operation reads and writes. Call `begin` immediately before dispatch. Dispatch only if the decision is `ready`.
3. Call `settle` with the operation ID and outcome. Use `receipt` to inspect the recorded outcome.

A fingerprint identifies content, not permission to modify it. Check authorization separately and avoid logging fingerprints of sensitive data.

## Decide whether to act or collect evidence

Call `delayedDecision(reconciler, input)` to compare an action now with observing, waiting or asking once before choosing. This read-only calculation cannot authorize a write. Supply only permitted options and rebuild the input after any material change.

- Use one row per possible world and signal combination. Supply positive integer weights and a separate nonnegative `unknownWeight` for outcomes outside the model. Repeated model suggestions about the same observation are not independent evidence.
- Give each action one net gain per row relative to abstention. Give each probe one observable signal per row and a cost that includes delay. Equal signals must be indistinguishable to the decision maker. Use safe integers in one common utility unit.
- Bound each option's loss outside the model with `unknownLoss`, or use `null` to exclude it. A probe's bound is additional to its fixed cost and the largest loss of any action its signal could induce. Do not derive these bounds or permissions from model confidence.

For example, with weights `[6, 3]`, unknown weight 1, gains `[-4, 10]` and maximum unknown loss 8, acting scores (−24 + 30 − 8) / 10 = −0.2. A read with distinct signals, cost 1 and no extra loss scores (30 − 8) / 10 − 1 = 1.2. A read that produces the same signal in both worlds cannot help.

`best` lists all positive maximizers. An empty list means abstain. Do not resolve ties by arrival order. The calculation assumes one information step and unchanged action payoffs except for probe cost. It scores a contingent plan, not a guarantee about later replanning. Always collect the real result, check current authority and call `begin` immediately before dispatch. Verify the effect separately from delivery.
