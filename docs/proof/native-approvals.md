# Proof: Native Phone Approvals

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `po-native`, approval digest binding, pinned evidence

## Prerequisites

- Local or remote Po host paired with `po-native` on iOS or Android.
- A session attempting an approval-gated action (for example, `calendar.create` or `plugins.enable`).

## Reproduction steps

1. Trigger an approval-gated action in a workspace session and attach supporting evidence via `approval.attachEvidence()`.
2. Close the laptop or disconnect the browser client while the approval is pending.
3. Open the pending approval on `po-native` (or via push notification / iOS Live Activity) and inspect the exact action and evidence.
4. Approve or reject the request.

## Expected vs observed output

- **Expected:** The pending approval survives client disconnects, displays the exact action and pinned evidence on mobile, and resumes the session upon approval.
- **Observed (static code verification):** Approvals persist in host storage with a digest of the action payload and attached evidence.

## Negative failure case

- If the assistant or environment mutates material parameters of the pending action after the digest was computed, the stale approval is invalidated and Po requires fresh human approval.

## Known limitations

- Push delivery and iOS Live Activities require a configured remote relay or native notification credentials.
