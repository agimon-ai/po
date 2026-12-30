# @agimon-ai/po-goal

Keep one objective and an optional token budget active across agent turns, with idle reminders and optional independent claim review.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

Completed, cleared, or blocked goals no longer contribute active work instructions. Goal history
is scoped to the repository. The main agent can submit verified work for review in Goal mode.

After two failed completion claims for the same active objective, Goal pauses and asks the host owner through Po Approval to clear it. Approval archives it as cleared, not verified. Rejection, cancellation or unavailable approval leaves it paused. Use `/goal resume` to continue. Editing or resuming invalidates the old request.

> **Alpha:** Goal behavior may change between releases.

## Requirements

- Node.js 24 or newer
- The Po background-work coordination service for idle reminders. If coordination is missing or unavailable, Goal does not assume the session is idle.

## Install

The seeded `presets.yaml` selects Goal in `default.packages`; it is not fixed host infrastructure.
Keep it there or select it through a layer. Goal starts inactive.

## Command grammar

```text
/goal <objective>
/goal -- <objective>
/goal --tokens 100k <objective>
/goal status
/goal pause
/goal resume
/goal edit [--tokens 1.5m] <objective>
/goal clear
```

Use `/goal -- <objective>` when the objective starts with a reserved word such as `status`.
Budgets accept compact values such as `100k` and `1.5m`. Starting or resuming a goal wakes the
agent on the session server. After a turn settles, Goal waits for same-session subagents,
runners, workflows, and their result handoffs, and for all pending messages to be processed.

After verifying every requirement, the main agent reads `await goal.current()`, confirms the objective and calls `await goal.complete({ id, summary, evidence })`. Completion archives the evidence after all required checks. Subagents cannot complete the goal.

When no safe work remains because of an external dependency, the main agent can call `goal.block({ id, reason, evidence })` immediately. This retains the unfinished goal without waiting for repeated failures. A first-turn blocker is valid if the failed operation shows why intervention is necessary.

**Settings > Reviews > Goal review** is off by default, including after upgrades. Evidence and mandatory policy checks still apply. Automatic uses the normal reviewer fallback order. Choosing a model pins it exclusively; if unavailable, the claim fails.

Only the main agent can submit claims to complete, block or resume a goal. It describes what happened in its own words. Tool IDs are optional hints. When Goal review is enabled, `po-review` must inspect original tool calls and results for this session and objective revision and check for contradictory outcomes. Copied output and compaction summaries are not proof. Reuse valid results even from before compaction. Address gaps before resubmitting. If review is unavailable, restore it first.

After the dependency changes, the main agent can inspect `goal.current()` and call `goal.resume({ id, evidence })` in the foreground with fresh proof recorded after the blocker. On success it continues in the same turn without resetting limits. The person can still use `/goal resume`. Only the person can lift a manual pause.

## Idle reminders

Goal sends one reminder per eligible idle turn. Idle handling makes no model call and never completes a goal or resubmits a rejected claim. Restart and compaction do not duplicate reminders. Pending work, messages and approvals defer continuation. Cancellation, pauses, blockers, completion and exhausted budgets or safety limits stop reminders.

## In Po Home

Once a session sets a goal, a `goal` group appears in the activity dock carrying the objective and
how far along it is. Its kebab menu edits the objective and the token budget, or removes the goal,
through `/goal` verbs. Removing archives to goal history and stops the turn in flight, so it asks first.

## Saved goal templates and `goalAdmin`

Reusable goal templates are stored per workspace in `.po/goals.yaml`.

In Help mode, the `goalAdmin` code-mode namespace manages those saved templates without changing the currently active session goal:

- `goalAdmin.list()` reads saved templates from `.po/goals.yaml`.
- `goalAdmin.add({ name, objective })` saves a reusable goal template (requires the main agent and person approval).
- `goalAdmin.remove({ name })` removes a saved template by name (requires the main agent and person approval).

Default continuation limits allow unlimited automatic turns and pause after three repeated tool-free outputs.

## State and history

Live Goal state and `goal-check` audit records are stored in session entries. Historical checker token usage
is included in Goal budget accounting. On Node, history is repository-scoped under:

```text
$PI_CODING_AGENT_DIR/goal-history/
```

The default Node path is `~/.po/agent/goal-history/`. On edge, history is under `.po/goal-history/` in the workspace filesystem. History retains up to 100 entries and
1 MiB. Corrupt history files are quarantined instead of being interpreted as valid goals. Clearing
or completing removes the active objective and status. Archived history remains until retention
or explicit deletion removes it. Failed archival retains the goal instead of discarding it.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Maintained by [Agimon](https://agimon.ai/about).

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
