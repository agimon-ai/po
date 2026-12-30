---
name: help-how-to-task
description: 'Diagnose and repair the task list in Help mode: a stuck or failed delegation, a quarantined store, missing reminders or wakes, and task telemetry in logsink.'
---

# Diagnose the task list

Use this when the task list misbehaves: a delegated task never settles, a write is refused, the store was quarantined, or reminders and timebox wakes stop arriving. For everyday use of the `tasks` namespace, read `codemode-how-to-task`; for the subagent runs behind delegated tasks, read `codemode-how-to-team`.

## Where the state lives

- The graph is one JSON document per session at `<pi agent dir>/po-task/<session key>/tasks.json`. `PO_TASK_STORE` overrides the path. Every commit bumps `rev`; a query never does.
- Writes take an advisory lock at `tasks.json.lock` and replace the file atomically through `tasks.json.tmp.<pid>`. A lock that is never released fails the write with `storeLockTimeout`; it does not corrupt the file.
- Corrupt content is never overwritten. The next commit renames it to `tasks.json.corrupt.<ms>` and starts empty. Startup reads stay fail-open, so a corrupt file shows an empty list until something writes.

## Triage in order

1. Read the open work: `await tasks.list()` in code mode (add `includeCompleted: true` for finished work, or `tasks.snapshot()` for the raw board), or `/tasks` in the session. A delegated task carries its run id, status and result.
2. Read telemetry for this session through the `logsink` namespace (see `codemode-how-to-logsink`). Every event starts with `po_task.`:
   - `delegation_failed` and `delegation_timed_out` warn once per run with the run's error. Cancelled runs never warn.
   - `delegation_orphaned` means nothing can finish the run any more (its process exited or restarted); the task went back to `pending`.
   - `store_quarantined`, `store_lock_timeout` and `store_read_failed` explain refused or empty writes.
   - `reminder_failed` explains a silent reminder; `session_start_degraded` names the startup step that failed.
3. Check the team side with `codemode-how-to-team` before steering or stopping a run.

## Bounded fixes

- **Failed delegation:** set the task back to `pending` (or straight to `in_progress`) and assign it again. Tasks blocked by it stay blocked until it completes, and reminders list them as waiting on a failed blocker.
- **Quarantined store:** inspect the newest `tasks.json.corrupt.<ms>` and recreate the useful tasks with one `upsert`. Do not copy the corrupt file back.
- **Lock timeout:** confirm no Po process still holds the session, then retry the write once. Never delete a lock another live process owns.
- **Clear refused:** `clear` keeps unfinished ordinary tasks unless `force: true` is passed. `/tasks clear` passes it for the person.
- **Child writes refused:** subagents may read the parent's list but never write it. Report the result to the main agent instead.

Stop and ask the person before deleting store files, or when the same fix fails twice.

## Find missing work

Use `tasks.list({ limit?, continuation? })` or `tasks.active({ limit? })` across dates for exact counts and frontier order. A partial Home view does not mean tasks were deleted. Use `tasks.search({date})` for a local update day and `tasks.get(id)` for full details. Review all routines with `tasks.reviewStanding()`, the only source of `reviewToken`, before reconciling. See `codemode-how-to-task`. Person-created trusted assistant sessions report evidence separately with `objectives.status()` and `objectives.record()`; task completion never supplies objective credit.
