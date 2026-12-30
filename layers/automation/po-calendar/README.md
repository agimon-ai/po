# @agimon-ai/po-calendar

Scheduled prompts, workflows, and plugin actions for Po that persist across restarts. The package lives
in `layers/automation/po-calendar` and is selected through the `calendar` layer, not
a mode. Local scheduling requires the host-scope Node server with filesystem and
SQLite services, with Calendar in the home default preset. A session-only selection
does not start that scheduler. Hosted Cloud scheduling uses its owning object's alarm.

## Usage

`po init` defines `calendar` in `~/.po/presets.yaml` and selects it in `copilot` and `minimal`. For a custom local host default, append `calendar` to that preset’s existing `layers` in the home file (the preset named by `defaultPreset`), then run `po sync`. A repository or session selection alone does not start the host scheduler.

Use the `calendar` code-mode namespace and its
[codemode-how-to-calendar guide](src/prompts/codemode-how-to-calendar/SKILL.md).
In Help mode, [help-how-to-calendar](src/prompts/help-how-to-calendar/SKILL.md)
covers direct scheduling and fallback tools, and
[codemode-how-to-calendar-admin](src/prompts/codemode-how-to-calendar-admin/SKILL.md)
covers the host-owner `calendarAdmin` namespace for managing other events on the
host. Hosts without code mode retain `calendar_schedule`, `calendar_list`,
`calendar_update`, `calendar_cancel` and the three Loop compatibility tools.
Hiding tools does not stop saved events.

- Schedule a one-off timestamp, an interval in seconds, or a five-field cron
  expression with an IANA timezone. Intervals run immediately on creation.
- Target a new session in an available workspace or an existing session. A
  session-owned event can target only its own existing session, not another one.
- `/calendar` lists this session's active and paused events. Use
  `/calendar pause id`, `/calendar resume id`, `/calendar cancel id`, or
  `/calendar run-now id` to manage them.
- The Calendar panel provides scoped event management and occurrence history.
  Change an event through its owning global, workspace, or session level.

Existing local schedules and history stay in the local SQLite store. Their server
must be running to dispatch work, and missed local runs are skipped rather than
replayed. Existing sleeping sessions wake for scheduled work; new prompt and action
sessions sleep after their work settles. A workflow event owned by a session on the
executing host launches from that session when the saved directory and assignment
match. Only Workflow creates a child for the run; Calendar creates no launcher.

## Cloud-owned scheduling

New session/workspace events from enrolled Node hosts and hosted Cloud sessions use
the organization's `PO_OWNER` authority. Existing local events are not migrated,
and an unavailable Cloud authority never silently falls back to local scheduling.

Central occurrences are picked up FIFO within an authorized security/setup/target
lane. Different events may execute concurrently and finish out of order. The
same-event busy gate still applies across revisions. Unstarted work expires after
one hour by default, configurable through `centralJob.pendingExpiryMs`; this is not
a running timeout.

Jobs are pinned to their origin host unless `centralJob.portable` is true. Portable
jobs require a new-session target, a named profile and a proven compatible live
setup. They run in the receiver's current workspace and directory, never the
source directory. Explicit assignment axes must match the applied source setup;
central creation captures its full assignment. Unknown implementation identity,
local-path configuration and unavailable profiles cannot authorize portable work.
Human/private/shared authorization is checked separately from setup compatibility.

Persisted worker receipts prevent replaying an uncertain run after it has already started. They do
not guarantee exactly-once external effects. Inspect history before retrying.

## Execution and ownership

Each event has exactly one of `prompt`, `workflow` or `action`:

- `workflow` takes a repository `key`, optional string `inputs`, and an optional
  launch `prompt`. Look up the workflow key before scheduling it. Calendar success
  means the launch returned a receipt, not workflow completion. Separate fires'
  downstream workflows may overlap.
- `action` takes a `launcherId` and JSON `input`. Look up an action-capable launcher
  and its schema first. Success means the plugin's `runOnce` work finished; history
  may include its summary. A missing action fails that occurrence, not the event.
- Optional `assignment` selects `profile`, `domains`, `preset` and `modes`.
  Workflow and assignment drafts use new-session targets. For a workflow that
  launches from its existing owner, the assignment checks that owner's setup
  without changing it. A workflow or action's selected preset must include Calendar.

Plugin writers use `@agimon-ai/po-calendar/calendarEvents` to create or upsert
session- or workspace-owned events. Their `source` identifies the package and
external ID. Users cannot edit these events, but can pause, resume, run now and
cancel them. Plugin re-sync preserves a user's pause or cancel.

Every event records a new occurrence as `skipped` with reason `busy` while any
earlier occurrence is queued or running, including across event edits. Run now
reports that conflict; inspect history. This gate covers workflow launch only.
Restart marks running occurrences interrupted and never replays them. Interrupted
actions can leave partial external effects, and cancellation cannot force a plugin
that ignores its signal to stop. Inspect history and external state before rerunning.

## Loop tools

`calendar.loopStart`, `calendar.loopList`, `calendar.loopStop`, and `/loops` remain compatibility entry
points. Built-in `po.default` interval and `po.cron` launchers create persisted
Calendar events. Custom launcher closures remain session-local.

Old in-memory loops cannot migrate. Recreate them as Calendar events. Cancelling
saved events is explicit; hiding tools or ending a session does not cancel them.
The retired `@agimon-ai/po-loop` package is not restored.

## Upgrade compatibility

Older Calendar events still load without a SQL migration. Older Calendar versions
cannot read events saved with the new workflow, action, assignment or source fields.
Back up the Po home `calendar` directory before upgrading; do not downgrade against
the updated store.

## Development

```sh
pnpm nx run @agimon-ai/po-calendar:build
pnpm nx run @agimon-ai/po-calendar:typecheck
pnpm nx run @agimon-ai/po-calendar:lint
pnpm nx run @agimon-ai/po-calendar:test
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
