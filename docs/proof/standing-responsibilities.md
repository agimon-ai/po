# Proof: Standing Responsibilities

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `po-calendar`, `po-task`, durable wake planning

## Prerequisites

- macOS or Linux host with Node.js 24+ and a configured Po workspace (`po init && po sync && po`).
- A session with `po-calendar` and `po-task` enabled.

## Reproduction steps

1. Open a workspace session and create a tracked task via `tasks.upsert({ subject: "Daily status check", description: "Inspect repo health" })`.
2. Schedule a recurring calendar event via `calendar.create(...)` targeting the session (requires human approval).
3. Restart the Po host process and inspect `tasks.list()` and `calendar.list()`.

## Expected vs observed output

- **Expected:** Both the task ledger entry and the scheduled calendar event persist across host restarts and resume without manual re-entry.
- **Observed (static code + unit test verification):** Task and calendar records are persisted in the workspace database and reloaded on host startup.

## Negative failure case

- Attempting to create or modify a calendar schedule without human approval is blocked by the approval gate (`needs the person`).

## Known limitations

- Standing routines still require a running local host or deployed Cloudflare/remote host to fire on schedule.
