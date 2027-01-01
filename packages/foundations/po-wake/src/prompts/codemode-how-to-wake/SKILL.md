---
name: codemode-how-to-wake
description: Plan this trusted assistant session's next wake, one durable private nudge to your future self, through the wake namespace.
---

# Use Wake

Po plans a trusted assistant session's next wake automatically when needed; no tool call is required at settle. `wake.schedule({ inMinutes, prompt })` is an optional override for the main agent of a trusted assistant session. Discover `wake` for signatures.

- `inMinutes` runs from 5 to 10080 (7 days). Pick the earliest time the next step can make progress, not a guess at the latest.
- `prompt` is the whole message you receive when woken, so write it for a future self with no memory of this run: what to check, where, and what done looks like. 1 to 4000 characters.
- There is one planned wake per session. A new call replaces the earlier one, so fold every follow-up into one prompt.
- Ownership across plugins: Profile holds your prose playbook and check-in defaults, Task holds flexible daily routines and counters (`@skill:codemode-how-to-task`), Calendar holds wall-clock or cron-bound commitments (`@skill:codemode-how-to-calendar`), and Wake coordinates trusted assistant session deadlines and nudges.
- While a wake is planned, the generic reminder holds. Routine wakes from other plugins (calendar, due tasks) still fire. When reconciled daily Task routines are satisfied with no due work, generic fallback reminders hold until rollover.
- The wake survives restarts. It is skipped if the applied profile changed since you planned it. When a `reminder`, `routine`, or `self` deadline fires, a read-only ephemeral evaluator checks current work first; if it decides not to act (or fails, times out, or is superseded), the session stays silent without receiving a raw wake nudge. The evaluator reads the conversation and your records: say in the conversation when work is finished, running or waiting for an answer, and keep the task record current, so due work is neither repeated nor skipped. Write the note of a planned wake so that it can be understood on its own.
- If `discover` does not list `wake`, do not try to call it. In an ordinary session, `/wake` only reports that wake is off.
- `wake.schedule({ inMinutes, prompt })` returns `{ scheduled, at }` and schedules one private nudge to your own future self, never a message to another session or a shared Calendar schedule. For messaging peers or coordinators, use @skill:codemode-how-to-network.
- Do not plan a wake to poll for work that already wakes you (a calendar event, a due task), and never put secrets in the prompt.

## Inspect omitted work

Wake evaluates all records before it selects lines. Do not schedule a wake to drain a page. Use `tasks.active()` for the full active board and `tasks.reviewStanding()` for setup coverage. On a person-created assistant, consult `objectives.status()` and @skill:codemode-how-to-objectives. A reminder is not evidence. A standing task can explicitly link `metadata.objectiveId`; only matching windows share a reminder, never credit.

If Help is off, use tasks.active() for the board. If objectives is unavailable, the main agent can read @skill:codemode-how-to-profile-objectives. Inspect evidence with @skill:codemode-how-to-intelligence and track dependencies with @skill:codemode-how-to-blocker. Team rules require Help and @skill:codemode-how-to-objective-admin.
