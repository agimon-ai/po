---
name: help-how-to-goal
description: Start a /goal, set a budget, pause or resume work, edit the objective and recover a stopped goal.
---

# Keep work going across turns with Goal

Start with `/goal Fix the CSV importer and run its tests`. Include a result you can check. A session holds one goal at a time. Starting another asks you to confirm before archiving and replacing the current one.

- Set an optional token budget: `/goal --tokens 100k Fix the CSV importer and run its tests`.
- If the objective starts with a reserved word, use `/goal -- status report for the release`.
- Check the objective with `/goal status` or `SPC g g` in the terminal. Use `SPC g l` for repository history.
- Use `/goal pause` to stop continuation without losing the objective. Use `/goal resume` to wake the agent again.
- Add a Definition of Done with repeatable `--done`: `/goal --done "All CSV importer tests pass" --done "Quoted fields import intact" Fix the CSV importer`. Quote each criterion; escape a quote inside it with a backslash (`\"`). A goal holds up to 12 criteria of 300 characters, numbered c1 to c12. Only you can change them, never the agent.
- Replace the criteria and keep the objective with `/goal edit --done "<criterion>"`, or remove them with `/goal edit --clear-done`. `/goal edit <objective>` without either flag keeps the current criteria.
- Change the objective with `/goal edit <objective>`. To change the budget too, supply the full objective: `/goal edit --tokens 1.5m Fix both importers and run their tests`.

When no safe work remains because of an external dependency, the main agent can call `goal.block({ id, reason, evidence })` immediately. This retains the unfinished goal without waiting for repeated failures. A first-turn blocker is valid if the failed operation shows why intervention is necessary.

**Settings > Reviews > Goal review** is off by default, including after upgrades. Evidence and mandatory policy checks still apply. Automatic uses the normal reviewer fallback order, defaulting to the host `fast` model tier before the session model (see `codemode-how-to-model-tiers`). Choosing a model pins it exclusively, with no tier fallback; if unavailable, the claim fails.

With a Definition of Done, `goal.complete` must include evidence for every criterion, or it fails at once with `member/invalid_args` before any review. The reviewer judges only those criteria and the objective, and marks each unproven one `[unmet:c2]`. After two failed completions, the approval card to clear the goal shows the full checklist with the agent's evidence, the score and the unmet criteria. Changing the criteria makes that approval stale.

Only the main agent can submit claims to complete, block or resume a goal. It describes what happened in its own words. Tool IDs are optional hints. When Goal review is enabled, `po-review` must inspect original tool calls and results for this session and objective revision and check for contradictory outcomes. Copied output and compaction summaries are not proof. Reuse valid results even from before compaction. Address gaps before resubmitting. If review is unavailable, restore it first.

After the dependency changes, the main agent can inspect `goal.current()` and call `goal.resume({ id, evidence })` in the foreground with fresh proof recorded after the blocker. On success it continues in the same turn without resetting limits. The person can still use `/goal resume`. Only the person can lift a manual pause.

## If work stops

Check `/goal status` and the latest message first. If the budget ran out, edit it before resuming. If review is unavailable, check the review provider. If archiving failed, fix the reported storage problem. The goal is retained on failure. Once the cause is resolved, use `/goal resume` if paused.

## Clear or complete?

Use `/goal clear` only to abandon the objective. Clearing does not verify the work or mark it complete. To finish normally, let pending work and messages settle. The main agent can use `goal.current()` and `goal.complete({ id, summary, evidence })` to archive verified work and remove the active goal. Goal sends one reminder per eligible idle turn. Idle handling makes no model call and never completes a goal or resubmits a rejected claim.
