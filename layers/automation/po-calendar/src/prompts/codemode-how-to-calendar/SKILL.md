---
name: codemode-how-to-calendar
description: Schedule durable prompts, workflows and plugin actions through the calendar code-mode namespace.
---

# Use Calendar

Discover `calendar` for signatures, then use it through `exec`. Calendar is a layer, not a mode. Local Node scheduling requires Calendar in the home default preset. Enrolled Node and hosted Cloud sessions route new events to their org's Cloud authority.

## Choose before creating

- Use a prompt for instructions to an agent. Use a workflow when a repository workflow owns the steps. Use an action when a plugin owns the work. Every event has exactly one of these.
- For an action, call `calendar.loopList()` first. Choose a launcher with `supportsActions: true`, read `actionInputSchema ?? inputSchema`, and supply matching input. Never invent launcher ids or inputs.
- For a workflow, discover the workflow namespace and look up the repository workflow key first. Inputs are strings. Its optional `prompt` overrides the workflow launch prompt.
- Cron uses five fields. Intervals are seconds. Missed runs are skipped, not caught up.
- Any schedule can set `randomDelaySeconds` (0 to 3600). On an interval it must be shorter than the cadence, and cron delay ends before the next tick. One-off times still must be in the future. Run now ignores the delay and leaves the schedule unchanged.

## Times are the person's

The system prompt names the person's timezone and where it came from: their profile, or the device they wrote from. Po may run on a server far from them, so never use the server clock's zone, `date`, or `new Date().toString()` to decide what "9am" means.

- Write one-off times as local wall time: `{ kind: 'once', at: '2026-05-01T09:00' }`. Calendar reads it in the person's zone and refuses a time a daylight saving change skips. Do not compute epoch milliseconds yourself.
- Omit `tz` for once and cron schedules; it defaults to the person's zone. Set it only when the person names another place ("9am New York time").
- Work out relative dates ("tomorrow", "next Monday") in the person's zone, for example with `new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(new Date())` for today's date there.
- When the timezone is unknown, Calendar refuses: ask the person where they are, then pass `tz`.
- Confirm back in their terms ("Weekdays at 09:00 Sydney time"), not UTC.

```ts
return await calendar.create({
  title: 'Check the release',
  prompt: 'Check release health and report any failures.',
  schedule: { kind: 'once', at: '2026-05-01T09:00' },
  target: { kind: 'existingSession' },
});
```

## Ownership and sessions

`calendar.list({ status: 'open', limit: 50 })` returns `{ events, cursor? }`. Pass the returned `cursor` with the same filters for the next page. Omit `status` to include completed and cancelled events. `sessionId` filters by owning session, not where a run happens. Narrow with `kind: 'once' | 'interval' | 'cron'`, `ownerLevel: 'session' | 'workspace' | 'global'`, and `q`, a case-insensitive search over title, prompt, workflow key, run session and workspace; a peer busy row matches only its shown title. For "what runs this week", pass `from` and `to` as ISO times with the person's offset (`'2026-12-01T00:00+11:00'`) or epoch ms: they keep events whose next run falls in `[from, to)` and drop events with no next run. Each full event carries `scheduleLabel`, its schedule in words; read that to the person instead of a raw cron string.

Regular sessions see their own events in full and same-workspace peers' busy rows (`view: 'busy'`). Use busy rows to plan around schedules, not as events you can change. Titles may be hidden if they came from a prompt or Calendar cannot tell how an older title was set. On Node, workspace coordinators can read full events in their workspace, and the Home coordinator can read full events on its host. Listing an event does not give permission to change it.

Only the Home coordinator has `calendar.hosts()`. Its answer is incomplete on purpose (`complete: false`): it names this host and, only when the person enabled the Calendar host pair for it, each owned host with a current Calendar-only pair consent from this host. Without that, `calendar.list({ hostId })` accepts this host's id and refuses every other host; with it, `list({ hostId })` reads that host. `hostUpdate(hostId, id, patch)` and `hostAction(hostId, id, 'pause' | 'resume' | 'cancel')` change another owned host's event only when `hosts()` lists it, and each call asks the person for that host, event and revision. Run now is never available there. `update` and `cancel` take no host and never fall back. A refusal means nothing ran: say the host was not reached, never that it has no events.

A coordinator can also `update`, `cancel`, `pause` and `resume` an event it can list but another session owns. Each asks the person first (shown the event, its owner and the change), and runs only if the event is unchanged since the review and this session is still a coordinator; otherwise nothing runs and you list again. For your own events, eligible foreground non-widening updates run without an approval card, while delegated, widened, or cross-owner writes still require approval; `pause`, `resume`, `cancel`, and `runNow` on your own events run at once. `runNow` on another session's event is refused. Do not pass an owner or a target that names this session for someone else's event; name the target ids in full.

Calendar is for scheduled work, not an alternate peer messaging route. For peer messages or coordinator session starts, see @skill:codemode-how-to-network and @skill:codemode-how-to-session.

Existing-session targets can only address this session. Omit its id. A new-session target needs `cwd`, with the workspace id defaulting to this session's workspace. Paths must belong to that workspace.

Workflows and `assignment` require new-session targets. An assignment can choose profile, domains, preset and modes; omitted axes use the workspace defaults. Look up available configuration rather than guessing names. A preset for a workflow or action must include the calendar layer. Unavailable modes fail the run before work is sent.

## Editing and run results

`update(id, patch)` keeps omitted fields. Null clears an optional prompt, workflow, action or assignment. Switching execution kind requires clearing the old field in the same update. The entire merged event must be valid. Non-delegated, non-widening updates to your own session event apply without asking; widening schedule/target or delegated changes ask for approval.

Events with `source` are plugin-managed: do not update them. Pause, resume, runNow and cancel remain available. Plugin re-sync preserves a person's pause or cancel. Do not cancel and recreate a plugin event to bypass ownership.

Every event skips a new fire with reason `busy` while an earlier occurrence is queued or running, even after an edit. `runNow` throws if it records that skip. Read history for the durable result. A missing plugin action fails that occurrence, not the recurring event.

When a `newSession` run ends or fails, the session that created the event gets one child report, waking it if dormant. The report names the child session and occurrence but never the raw error: open the child session or `history` to diagnose, then resolve the blocker or message the child with `network.send`.

Workflow success means its launch returned a receipt, not that the workflow finished. History contains the receipt. Workflow sessions stay open; downstream work from separate fires can overlap. Action success means the plugin's work finished and may include a summary. Neither event ids nor occurrence ids guarantee exactly-once external effects.

Downtime never replays work. Restart marks running occurrences interrupted. Interrupted work can leave partial effects: inspect history and external state before asking to run again.

## Central FIFO scheduling contract

New central events are pinned to their origin host by default. Set
`centralJob: { portable: true }` only for a new-session target with a named profile
and a proven portable applied setup. Explicit assignment axes must already match
the calling session. Central creation captures its full applied assignment.
Portable work runs in the eligible receiver's current workspace and directory,
not the source directory. Missing implementation identity and local-path setup
cannot authorize portable execution. Never invent a workspace mapping.

Pickup is FIFO per authorized security/setup/target lane, not completion order.
Different events may run concurrently; the same-event busy gate still applies.
Unstarted work expires after one hour by default; `centralJob.pendingExpiryMs`
changes that deadline, not a running timeout. Neither event nor occurrence IDs
promise exactly-once external effects. Inspect history before retrying.

Existing local events and history remain local. Never migrate or recreate them
implicitly, and never fall back to local writes when Cloud is unavailable.
Discover the available API and confirm runtime support before offering central
scheduling. Source checks and isolated tests are not proof of a deployed worker.

## Compatibility

`loopStart`, `loopList` and `loopStop` are compatibility methods. `po.default` and `po.cron` become durable events. Other launchers start session-local loops, not durable action schedules. Prefer `create` for new scheduling work. Hosts without code mode retain the four direct Calendar tools (`calendar_schedule`, `calendar_list`, `calendar_update`, `calendar_cancel`) and the `help-how-to-calendar` guide.
