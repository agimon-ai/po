---
name: help-how-to-wake
description: 'Use @agimon-ai/po-wake: why a trusted assistant session was or was not woken, how the read-only proactive wake evaluator decides whether to act, how plugins supply standing work, and how wakeAdmin sets host-wide evaluator, planner and profile check-in defaults.'
---

# Autonomous wake

po-wake owns the durable timer. Only trusted assistant sessions are eligible, and no standing-work provider is required.

## How it decides

- Plugins register a provider on the session service `po/wake-records`. Each record is one piece of standing work.
- A record that `covers` (an event due within the session's wake period, or one running) postpones reminders and routine wakes.
- A record that is `due` (such as a standing task under its target this window) asks for a routine wake: a durable
  one-off wake 15 minutes after the last turn ended. A new turn withdraws it, so it only fires after 15 quiet minutes.
  A due record can supply a private `prompt` with instructions for that work.
- After a routine wake fires, no new one is scheduled until a due record changes its `progress` (a run lands or
  its window rolls over). Until then the ordinary reminder applies.
- If the host was offline at the deadline, it makes one late check rather than replaying missed periods.
- If any provider cannot answer, the outcome is unavailable, never "nothing covers".

## Checking a session

- `/wake` lists every record with `[covers]` and `[due]` marks.
- `/wake describe` shows the effective period and its source, every armed deadline (slot, time, origin) and the
  last delivery, planner, or evaluator outcome. It never shows a planned nudge's text, evaluator prompts, or private reasoning.
- Only trusted assistant sessions are woken.

## Wake planner

- After an uncovered turn, Wake asks a side model whether to plan an earlier `self` wake, from 5 minutes up to the
  ordinary reminder period. It uses the host-wide planner model and reasoning when set, otherwise the current session
  model.
- Planning does not start a session turn. If no plan is made, the delayed reminder stays armed. Reopening the
  session restores timers without starting a check-in or planning call.
- A newer run, a profile change, a timeout or a bad reply discards the answer. The planner never replaces the session's
  own plan, and new input drops a model plan.

## Proactive wake evaluator

- When a `reminder`, `routine`, or `self` deadline fires and passes eligibility, coverage, quiet-period, profile-fence, and authority checks, Wake evaluates it inside a private, memory-backed, strictly read-only ephemeral fork (`PO_EPHEMERAL_FORK_CONTRACT`, `caller: 'fork-readonly'`).
- The small model is shown what is due with its instructions, the note of a planned wake, standing guidance and the evidence of other plugins, and answers once with one JSON object: a short reason, the decision and, when it acts, the action. It hands over due or planned work unless the conversation shows that it is finished, running, stopped by the owner or waiting for an answer. A quiet answer to due or planned work without a reason is refused. Records the host writes when it opens the session do not start a second run.
- Without the evidence service, due and planned work is still checked from the conversation and this list; only an optional check-in waits. A check that cannot run logs a warning.
- The fork has no write, temporary-folder write, shell, MCP, approval, or messaging authority, and creates zero durable child transcripts or parent DB writes. Its usage is recorded to `po/auxiliary`.
- The fork validates a strict JSON decision (`{ shouldAct: false, action: null }` or `{ shouldAct: true, action, thought? }`) with up to 3 bounded corrective steers and up to 2 bounded freshness re-evaluations for concurrent main-session activity.
- Negative (`no-op`), invalid, superseded, timed-out, aborted, revoked, or unavailable evaluations leave zero main-conversation messages and never fall back to raw wake nudges. A positive (`act`) evaluation admits one custom `wake-nudge` entry with `details.initiative`. Only setting `enabled: false` explicitly rolls back to direct nudges.
- Models resolve in order: the host `fast` model tier and higher tiers (each entry with its own thinking effort; see `codemode-how-to-model-tiers`), then `planner`, then the current session model. There is no separate wake model list; models cooling down after a failure are skipped.
- The post-settlement scheduling planner (`wakePlanner`) remains separate from the wake evaluator.

## Changing the defaults

- In Help mode, the `wakeAdmin` namespace explains a session's next wake, changes the selected profile's `wake`
  block, and sets the host-wide evaluator and planner settings. Its guide is `codemode-how-to-wake-admin`.

### Configure the host-wide planner

In Help mode, the main agent can run `await wakeAdmin.read()` to inspect `planner`. This setting affects every trusted assistant session on this host, regardless of profile. It is stored under `wake.planner` in the host `config.yaml` (host-only; never a workspace or session key, see `help-how-to-config`). A host that has not saved it there yet keeps reading the legacy `po_wake_settings` row until the next save moves it.

1. Choose a tier (`fast`, `standard`, `strong`; it expands to that tier's first healthy model and its reasoning) or an available `provider/model-id`, and a `thinkingLevel`: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`.
2. Propose, for example, `await wakeAdmin.setPlanner({ model: "openai/gpt-5-mini", thinkingLevel: "medium" })`. Changes require host-owner approval. If another change makes the review stale, read again, reconcile the change and propose it for fresh approval.
3. Omit a key to preserve it. Use `await wakeAdmin.setPlanner({ model: null, thinkingLevel: null })` to clear both overrides. An unset model uses the current session model and unset reasoning means none. If a configured model is unavailable, Wake leaves the default reminder armed rather than retrying with the session model.

### Configure the host-wide evaluator

In Help mode, the main agent can run `await wakeAdmin.read()` to inspect `evaluator`. This setting is stored under `wake.evaluator` in the host `config.yaml` (legacy hosts fall back to the `evaluator` row in `po_wake_settings` until the next save) and affects every trusted assistant session on this host.

1. Supported fields are `enabled` (boolean), `steeringPacketEnabled` (boolean; defaults to enabled), `model` (`provider/model-id`), `thinkingLevel` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`), `maxTurns` (integer `1` to `32`, default `12`), and `timeoutMs` (finite ms `1000` to `600000`, default `120000`).
2. Propose, for example, `await wakeAdmin.setEvaluator({ maxTurns: 12, timeoutMs: 120000 })`. To change which model wake checks use, set the `fast` tier with `modelTierAdmin.set()` instead. Changes require host-owner approval and use compare-and-set. If another change makes the review stale, read again and propose again.
3. Omit a key to preserve it; pass `null` to remove it so defaults apply (`enabled` and `steeringPacketEnabled` default to enabled). Setting `enabled: false` is an explicit rollback that disables evaluator runs and sends direct nudges instead; setting `steeringPacketEnabled: false` disables steering packet collection.

## Inspect omitted work

Wake evaluates all records before it selects lines. Do not schedule a wake to drain a page. Use `tasks.active()` for the full active board and `tasks.reviewStanding()` for setup coverage. On a person-created assistant, consult `objectives.status()` and @skill:codemode-how-to-objectives. A reminder is not evidence. A standing task can explicitly link `metadata.objectiveId`; only matching windows share a reminder, never credit.

Without Help, check tasks.active(). Only trusted assistants can schedule a private nudge with @skill:codemode-how-to-wake. If objectives is unavailable, the main agent can read @skill:codemode-how-to-profile-objectives. Inspect evidence with @skill:codemode-how-to-intelligence and track dependencies with @skill:codemode-how-to-blocker. Team rules require Help and @skill:codemode-how-to-objective-admin.
