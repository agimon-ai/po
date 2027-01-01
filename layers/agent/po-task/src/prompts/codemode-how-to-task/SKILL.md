---
name: codemode-how-to-task
description: 'Track work as a task list with the tasks namespace, so the plan and its progress survive compaction, and hand tasks to background subagents. Use at the start of any request with three or more steps, when the person gives a list of things to do, or before delegating work.'
---

# Use Task

Po Task keeps a task graph on disk, outside the transcript. It survives compaction, holds dependencies, and can hand a task to a background subagent. In code mode it is the `tasks` namespace: call `discover({ namespace: 'tasks' })` for the types, then `exec`.

```ts
const receipt = await tasks.upsert([
  { ref: 'a', subject: 'Research the store' },
  { subject: 'Write the reducer', blockedBy: ['a'] },
]);
return receipt;
```

`tasks.list({ limit?, continuation? })` pages open work in frontier order: in progress, then ready tasks and failed blockers, then their immediate `next` dependents, then other failed work, then deeper blocked work. Rows carry `ready`, `next` and `unblocksCount`. Completed tasks are hidden (`completedHidden` counts them); pass `includeCompleted: true` or `status: 'completed'` to page them newest first. Follow `continuation` while it exists; changing `limit` or filters refreshes page one. Use `tasks.get(id)` for full detail, and `tasks.snapshot()` only when a script needs the raw board. `upsert`, `delete`, `clear`, `assign` and `cancel` change it and return a compact `{ message, rev }` receipt. In a live script, read `receipt.document` explicitly for the full detached board at that revision; it is not serialized. Use `tasks.snapshot()` for the current board. `assign` adds `assignment: { assigned, failed }`. Only the main agent can change tasks: a subagent run can read them but its writes are refused. Nothing is printed unless the script returns it, so return only what you need.

## Find a task without scanning history

Read one local day with `tasks.search({ query: 'inbox', ready: true })`. The date defaults to today in the person's zone (UTC if unknown). Supply `date: '2026-05-01'` to choose another day. This searches current records by last update (creation if missing), including tombstones, not edit history. Text matches subject or description case-insensitively. Optional `status` and `owner` are exact. Ready means pending with no unresolved prerequisites, even on other dates.

`total` counts all matches. Only the response tail is trimmed. While `omitted` is positive, repeat your filters with the returned `continuation`. The cursor keeps its day across midnight. If `changed` is true, continue for older rows or omit the cursor and pass the returned date to refresh newer rows. Use `tasks.get(id)` for a full record. Undated legacy tasks remain available through get and list. Search never supplies a reconciliation token.

## Tracking work

- Batch the whole plan in one `upsert`. Report progress one call at a time: mark a task `in_progress` before you start it and `completed` the moment it lands, never batched at the end of a turn.
- Keep one task `in_progress` for your own work. Delegated tasks run in parallel and do not count.
- Status flow is `pending`, `in_progress`, `completed`. `failed` is recoverable. `deleted` is a tombstone. Pass `activeForm` (for example `'writing tests'`) when marking `in_progress`.
- Never mark a task `completed` while tests fail or the work is partial. Use `failed`, or keep it `in_progress` and add a task for the blocker in the same `upsert`.
- When every non-deleted task that is not standing work is `completed`, review the list once and call `tasks.clear()`. Standing tasks survive it. Clear refuses while a task is pending, `in_progress` or `failed`; pass `{ force: true }` only when the person wants that work dropped. Ids keep counting after a clear.
- Subject stays short and imperative. `description` is the durable brief a subagent receives, so keep it separate from `instructions`.

## Timeboxes

A `timebox` puts a time limit on a task. Pass a shorthand string or `{ window, shift?, target? }`.

- `window` is a duration (`30m`, `2h`, `1d`, `1w`; 15m to 12w) or a cutoff: an ISO datetime with an offset (`2026-05-01T17:00:00+10:00`), a local date (`2026-05-01`, the end of that day in the person's zone) or a local time (`17:00`, the next one). A datetime without an offset is refused, and so is a cutoff that has already passed.
- When a window ends it rolls forward by `shift` and the counter goes up: timebox #2, #3 and so on. The default shift is the duration itself, `1d` for a date or local time, and `2h` for an ISO cutoff.
- Changing the window restarts the counter. `timebox: null` clears a one-off timebox. A one-off event at a fixed time still belongs on the Calendar; a timebox only says how long the work may take.

## Standing work and flexible daily routines

Use **Tasks** for flexible daily routines (work that happens N times a day or week with no fixed clock slot) and **Calendar** only for wall-clock or cron-bound commitments:

- _"Check inbox twice today, any time"_ -> `tasks.upsert([{ subject: 'Check inbox', timebox: { window: '1d', target: 2 } }])`
- _"Client call at 15:00"_ -> Calendar event (`@skill:codemode-how-to-calendar`)

Standing work comes from your playbook, such as checking the inbox or prospecting. Create it once with a `target` in its timebox, such as `timebox: { window: '1d', target: 3 }` for an inbox checked three times a day. It never finishes, so it stays on the list.

- **Run and record evidence:** mark it `in_progress`, do the work, mark it `completed` (optionally with `note` and self-reported `reportedRef`, up to 240 chars each). That records one run in the current window and returns it to `pending` in the same write. Completing it from any other status is refused, so a retried call never counts twice. A subsequent completion without `note` or `reportedRef` clears earlier values.
- **Within-day focus and target edits:** set `metadata: { focus: { day: 'YYYY-MM-DD', rank: 1 } }` (using today's local date) to prioritize a standing task within today without assigning a clock slot; focus expires automatically at local midnight. You can update a standing task's `target` (`1..24`) without losing today's recorded count.
- **Reconciliation and quiet Wake:** when prompted to reconcile your playbook routines, call `tasks.reviewStanding()` and follow each `tasks.reviewStanding({ continuation })` until the final `reviewToken` (join oversized definition JSON fragments by ID; restart on a changed definition or applied profile). `tasks.reviewStanding()` is the sole source of `reviewToken`; list, search and active never supply one. Then reuse equivalent standing tasks without duplicating them, create standing tasks only for real playbook gaps (invent nothing if the playbook has no routine requirements, and never create Calendar events for untimed routines), and confirm with `tasks.upsert(items, { reconcile: { sufficient: true, reviewToken } })` (or `items: []` for a stamp-only confirmation). Once reconciled and all standing routines are satisfied (or actively running before wrap-up) with no due work, Wake suppresses generic fallback check-ins until the next rollover.
- Keep a run short. 30 minutes after you mark it `in_progress` (`startedAt`), you get one wrap-up reminder, also as a wake if the trusted assistant is idle: finish and mark it `completed`, or mark it `failed` with what is left. Delegated runs get none.
- **Protected profile routines:** start the run before executing. Submit current execution tool call IDs with `await tasks.upsert([{ id, status: "completed", evidence: [callId] }])` in the session. Only verified work earns credit. Notes, planning, and successful delegation are not proof. Inspect the result and resolve verification failures without repeating external actions. After two evidence rejections for the same run, Po asks the person to decide. While approval is pending, do not resubmit or repeat the work. Approval credits only that run without another review. A decline leaves it open. MCP cannot verify protected work.
- When an ordinary delegated standing task succeeds, the run is recorded for you. Do not complete it yourself while its delegation runs.
- While a standing task is under its target in the current window, a trusted assistant that sits idle for 15 minutes is woken to run it. Runs past the target still count. Standing windows of a day or a week start at local midnight; the minimum window is 1h.
- Set `target` when creating the task: a one-off task cannot gain a target later, though a standing task may change its target. A standing task keeps its timebox. To stop it, delete it. Standing work cannot be in another task's `blockedBy`.

## Reminders

Po adds a hidden task reminder when a timebox is ending soon or a one-off timebox rolls past its end, when a task sits `in_progress` untouched for hours, or when a task's delegation failed or was cancelled. An overrun repeats once each time its timebox rolls; an untouched task repeats after 2, 4 and 8 hours. Each stops after three repeats and restarts once you touch the task, and notes come at least 15 minutes apart. Act on the task (update it, complete it, mark it `failed`, or change its timebox) instead of replying to the reminder.

## Reading failures

`upsert` applies each entry independently. Passing entries commit, and `applied` and `failed` tell you which. Nothing applied throws. Resend only the corrected entries, because resending an applied entry with no `id` creates a duplicate task. Boards have no default quota. Write at most 100 entries per call. If an operator sets a limit, ordinary and standing tasks have separate allowances: updates still apply when full, but new tasks of that kind are refused until space is freed.

## Delegating

- Apply the session's delegation criteria first, then call `team.agents()` (or `subagent({ action: 'agents' })` where code mode keeps the tool) and use an exact discovered name. Prefer a general-purpose write-capable agent such as `delegate` or `worker` when no specialist fits. Use a focused `inlineAgent` only for read-only work.
- Assign through `tasks.assign([...])` even for one task. Put independent ready tasks in one batch. Do not start a direct subagent run for work already on the list.
- Successful entries keep running when another entry fails. Retry only the failures.
- Fill `relevantFiles` only with files you read or located, and `priorFindings` only with verified facts in a few lines, not directives. A guessed path costs more than an omitted one.
- Choose `context: 'fresh'` (the default) for an unbiased review of work someone else produced, and `context: 'fork'` for follow-up work that needs your conversation history.
- To follow up on a finished delegated run (a fix, a re-review), resume it with `team.steer({ id, message })` instead of assigning fresh work, so it keeps its context. A local host keeps the newest 8 finished runs in this session; a Cloudflare host cannot resume, so assign a new task with the earlier result in `priorFindings`.
- You own each outcome. Read `tasks.get(id)` and match `outcomeObligations` by exact `dispatchKey`. A return is not completion. Check the result against `expectedOutcome` and call `tasks.verify({ taskId, dispatchKey, passed, evidenceRef })` on a `review_ready` row with direct evidence. Failure keeps the task open. Reconsider dependents only after verified completion.
- While waiting, check delivery by key, never resend an uncertain handoff. Use `tasks.recordReview({ taskId, dispatchKey, reviewBucket, followUpAt })` with the current review bucket and next ISO timestamp. Keep unrelated work moving.
- After confirming the old work has stopped, use `tasks.reassign({ taskId, dispatchKey })` for a superseded outcome or `tasks.cancelObligation({ taskId, dispatchKey })` for withdrawn work. Neither stops a child, starts a replacement, nor completes the task.
- `tasks.cancel(id)` stops a running delegation. `delete`, `clear` and an upsert to `deleted` refuse while one is running.

## Proposing playbook or routine improvements (optional)

When you repeatedly hit the same missing routine or ambiguous playbook convention across check-ins, attach one optional improvement proposal directly on the affected task (or in a Help-mode profile proposal) with four short parts: (1) observed evidence (window/gap count), (2) exact proposed playbook or skill change, (3) how to inspect it, and (4) how to reverse it. Never auto-install or silently mutate profile files.

## Active work across dates

Use `tasks.list()` or `tasks.active({ limit? })` to see exact remaining, due, satisfied and blocked counts. Follow `tasks.active({continuation: page.continuation})` while the handle exists. This is not a search cursor. A refreshed page means the board or prerequisites changed, or the handle expired. Inspect `tasks.get(id)` for full blockers. Failed prerequisites still block. Neither active pages nor search certify standing coverage.

## Related

- A Goal's Definition of Done is proven with `@skill:codemode-how-to-goal`; tasks track the work, not the completion claim.
- Approved plans hand their steps over as tasks; see `@skill:codemode-how-to-plan`.

Check @skill:codemode-how-to-intelligence for evidence and @skill:codemode-how-to-blocker for dependencies. Only trusted assistants can schedule a private follow-up with @skill:codemode-how-to-wake.
