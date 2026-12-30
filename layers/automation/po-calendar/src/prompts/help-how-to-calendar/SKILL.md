---
name: help-how-to-calendar
description: 'Schedule durable prompts, workflows and plugin actions with Calendar and manage saved events'
---

# Use Calendar

Use Calendar for prompts, workflows or plugin actions that must run later or repeat.
Select the `calendar` layer, not a mode. The local Node scheduler needs Calendar in
the home default preset. Enrolled Node and hosted Cloud sessions route new events
to their org's Cloud authority. Help exposes this guide; it is not required to schedule.

When code mode is available, use the `calendar` namespace and load
`codemode-how-to-calendar`. The four direct Calendar tools (`calendar_schedule`,
`calendar_list`, `calendar_update`, `calendar_cancel`) are hidden while code mode is bound; this guide covers their fallback on
hosts without code mode. Calendar is for scheduled work, not an alternate peer
messaging route.

## Schedule and manage

- `calendar_schedule` takes `title`, `schedule`, `target`, and exactly one of
  `prompt`, `workflow` or `action`, plus optional `assignment`.
  Ownership comes from the calling session, never from tool input.
- `workflow` takes a repository `key`, optional string `inputs` and optional launch
  `prompt`. Look up the workflow key before scheduling. `action` takes `launcherId`
  and JSON `input`: inspect `calendar.loopList()` in code mode for `supportsActions` and
  `actionInputSchema ?? inputSchema` first. Never invent keys or launcher input.
- `assignment` can select `profile`, `domains`, `preset` and `modes`.
  Workflows and assignments require new-session targets. Look up configuration
  names first. Workflow and action presets must include Calendar; unavailable
  assigned modes fail the run before work is sent.
- Schedules are `{ kind: 'once', at, tz? }`, `{ kind: 'interval', seconds }`, or
  `{ kind: 'cron', expr, tz? }` (five fields). Give a one-off `at` as local wall time
  such as `'2026-05-01T09:00'`, not epoch milliseconds you computed. `tz` defaults to
  the person's timezone named in the system prompt; set it only when they name another
  zone. Never use the server's zone: Po may run far from the person. When their zone is
  unknown, ask them. An interval's first run starts now unless a delay is set.
- Each schedule accepts `randomDelaySeconds` from 0 to 3600. The delay must be
  shorter than the interval; cron runs stay before the next scheduled time.
  A one-off still needs a future scheduled time. Run now ignores the delay and
  does not change the schedule.
- Targets are `{ kind: 'existingSession', sessionId }` or
  `{ kind: 'newSession', workspaceId, cwd }`. A session-owned event can drive
  only its own existing session. New-session directories must belong to an
  available workspace or its known checkout.
- `calendar_list` returns a page of events and an optional `cursor`. Pass it back
  with the same filters for the next page. Use `status: 'open'` for active and
  paused events, `kind` for once, interval or cron, `ownerLevel` for session,
  workspace or global owners, `from` and `to` (epoch ms or ISO time with an
  offset) for a next-run range, and `q` to search title, prompt, workflow key,
  run session and workspace. Full events carry
  `scheduleLabel`, the schedule in words. Peer busy rows are read-only. Use an
  owned event's durable ID with `calendar_update({ id, ... })` (eligible foreground
  non-widening own-event updates run without an approval card; delegated, widened, or
  cross-owner writes still require approval) or `calendar_cancel({ id })`.
- `/calendar` lists events. `/calendar pause id`, `/calendar resume id`,
  `/calendar cancel id`, and `/calendar run-now id` manage owned events.
  Use the Calendar panel for scoped management and occurrence history.

Saved events survive session shutdown and server restart. Hiding Calendar tools
is not cancellation. The server must run to dispatch work; missed runs are skipped,
not replayed. Existing sleeping sessions wake; new prompt and action sessions sleep
after settling. Workflow launcher sessions stay open.

Plugin-managed events have `source` metadata. Users cannot edit them, but can pause,
resume, run now or cancel. Plugin re-sync preserves a user's pause or cancel. Never
recreate an event to bypass its ownership.

A fire is recorded as `skipped` with reason `busy` while any earlier occurrence of
the same event is queued or running, even across edits. Run now reports this as a
conflict. Workflow success means launch returned a receipt, not that the workflow
finished; downstream workflows from separate fires can overlap. Action success
means the plugin's work finished and may include a summary. A missing action fails
only that occurrence, leaving the event active.

Restart marks running work interrupted and never replays it. Interruption can leave
partial external effects; event and occurrence IDs do not guarantee exactly-once
effects. Inspect history and external state before rerunning. Never promise success.
Back up the Po home `calendar` directory before upgrading: older Calendar versions
cannot read events saved with the new fields.

## Central FIFO scheduling contract

Central events are pinned to their origin host by default. Portable work needs
`centralJob.portable: true`, a new-session target, a named profile and a proven
compatible applied setup. It runs in the receiver's current workspace/directory,
never the source directory. Explicit assignment axes must match the applied source
setup. Unknown implementation identity or local-path setup cannot authorize
portable execution. Human/private/shared authorization is separate from compatibility.

Pickup is FIFO per authorized security/setup/target lane, not completion order.
Different events may run concurrently; the same-event busy gate remains.
Unstarted work expires after one hour by default, configurable through
`centralJob.pendingExpiryMs`. This is not a running timeout. Durable receipts do
not promise exactly-once external effects. Inspect history before retrying.

Existing local events and history stay local. Never migrate or recreate them
implicitly, and never fall back to local writes when Cloud is unavailable.
Discover the API and confirm runtime support before offering central scheduling;
source checks and isolated tests are not evidence of a deployed worker.

## Loop tools

In code mode, `calendar.loopStart` with `po.default` or `po.cron` creates a durable recurring event;
`calendar.loopList`, `calendar.loopStop`, and `/loops` remain compatibility entry points. Custom launcher closures
are still session-local. Old in-memory loops cannot migrate: ask users to recreate
them as Calendar events. Never claim existing loops were automatically preserved.

See the package [README](../../../README.md) for runtime requirements and
compatibility details.
