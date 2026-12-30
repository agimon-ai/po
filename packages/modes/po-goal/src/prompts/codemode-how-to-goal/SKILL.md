---
name: codemode-how-to-goal
description: Describe execution results for goal.complete and goal.block. Use goal.resume after an external blocker clears. Reconcile pending work and reuse existing evidence.
---

# Act on a Goal reminder

1. Read the full objective in the active Goal context. A `[goal]` reminder asks you to reassess progress. It is not a review verdict. Check each requirement against the current files and state.
2. Reconcile pending tasks, subagents, runners, workflows and messages. Keep independent work moving, then incorporate their results before reporting. A launched check is not a passing check.
3. Match direct results to the requirements they prove. Verify only missing or stale evidence. For example, if the build passed but the packaged files were never checked, inspect the package rather than rebuilding unchanged code.

When available, use these read-only checks separately. Replace the placeholder with the ID from the original run.

```ts
return await tasks.active();
```

```ts
return await runner.logs({ id: '<runner-id>', lines: 60 });
```

## Complete the goal

The main agent should close the goal as soon as all requirements are verified and pending work has settled. Read `await goal.current()` and compare the returned objective with the work you verified. If it changed, reassess the new requirements first. If no goal is active, do not attempt completion.

Use the opaque ID from `goal.current()` in the same script, not a history ID. Include a summary and specific evidence from checks you actually ran (1 to 4000 characters each). Describe checks and outcomes in your own words. Tool IDs are optional hints. Replace the example objective and results with your own:

```ts
const current = await goal.current();
if (current?.objective !== 'Fix CSV export and verify all 48 rows') return current;
return await goal.complete({
  id: current.id,
  summary: 'Fixed CSV export and verified the output.',
  evidence: 'All 12 CSV export tests passed. All 48 exported rows matched the source.',
});
```

When `goal.current()` returns `criteria` (the person's Definition of Done, `c1`..`cn`), verify each one and pass `criteria` with one entry per ID: `status` is `'met'` or `'not_applicable'`, and `evidence` (1 to 1000 characters) names the observed result. You cannot change the criteria; only the person can.

```ts
const current = await goal.current();
if (!current) return current;
return await goal.complete({
  id: current.id,
  summary: 'Fixed CSV export and verified the output.',
  evidence: 'All 12 CSV export tests passed. All 48 exported rows matched the source.',
  criteria: [
    { id: 'c1', status: 'met', evidence: 'pnpm test csv-export: 12 passed, 0 failed.' },
    { id: 'c2', status: 'met', evidence: 'Diffed the 48 exported rows against the source table: no differences.' },
  ],
});
```

A missing, unknown or repeated criterion ID fails at once with `member/invalid_args`, before any review and without counting as a failed attempt. Fix the input and call again.

Check the result before reporting success: a score of 8 or lower, or any `failedCriteria`, is a failed attempt. After a failed goal.complete, resolve the cause before one further attempt. After two failures stop. Goal pauses and requests owner approval to clear it without marking it complete. Do not retry or call goal.block while waiting. A result with `approvalId` is not a completion. Respect pauses, cancellation, budgets and safety limits.

## Retain a blocked goal

When an external dependency prevents all remaining work and you have exhausted safe alternatives, use `await goal.block({ id, reason, evidence })` in a foreground script. Confirm the objective with `goal.current()` first, just as for completion. Include the exact change needed in `reason` (1 to 1000 characters) and the observed failure and attempted recovery in `evidence` (1 to 4000 characters). When the goal has criteria, add `blockedCriteria: ['c2']` naming the unmet criteria the dependency blocks. Do not include credentials. You need not repeat a known failure for three turns.

Do not block for a transient error, a running check, a pending approval or work you can still do yourself. Tell the person what intervention is needed. They can use `/goal resume`.

## Respond to review and resume

**Settings > Reviews > Goal review** is off by default, including after upgrades. Evidence and mandatory policy checks still apply. Automatic uses the normal reviewer fallback order, defaulting to the host `fast` model tier before the session model (see `codemode-how-to-model-tiers`). The Reviewer accepts a tier (`fast`, `standard` or `strong`) or a custom `provider/model-id`. Choosing a tier follows that tier's resolved chain with no session fallback; choosing a custom `provider/model-id` pins it exclusively, with no tier fallback; if unavailable, the claim fails.

With Goal review enabled, completion, blocking and resumption require approval. `goal.complete`, `goal.block` and `goal.resume` return `{ id, score, verdict, failedCriteria? }`, never a status. The reviewer scores how well the requested action is justified from 0 to 10, and only a score above 8 is accepted. The verdict explains the score and names any missing proof: submit that proof and retry. Violated policy rules lower the score. Without review there is no score. The reviewer checks original tool calls and results from this session and objective revision for supporting and contradictory evidence. Reuse valid results even from before compaction. Copied output and summaries are not proof. Resolve the specific gap before resubmitting. Do not loop on a reviewer outage.

With a Definition of Done, the reviewer judges only the listed criteria and the objective's explicit requirements. It tags each unproven criterion `[unmet:c2]` in the verdict and lists it in `failedCriteria`. Prove exactly those criteria before the one further attempt.

Failures carry `error.code`. `member/invalid_args` means fix the input; it costs no attempt. `goal/already_completing` means a completion is running: do not retry. `goal/pending_messages`, `goal/background_pending` and `goal/approval_pending` mean settle that work first. `goal/review_unavailable` means restore the reviewer. `goal/run_ended` means read `goal.current()` in a new exec. `goal/not_eligible` and `goal/approval_unavailable` mean stop and tell the person.

For a blocked goal, read `goal.current()` and check the specific dependency again. If a fresh result recorded after the blocker shows it has cleared, call `await goal.resume({ id, evidence })` (add `unblockedCriteria` to name the criteria it frees) in the foreground and continue in this turn. Do not queue another turn, lift a human pause or bypass an approval or limit.

## Related

- Track the work behind each criterion with `@skill:codemode-how-to-task`; `tasks.active()` shows the in-progress and ready frontier first.
- An approved plan with a `## Goal Definition of Done` section seeds the criteria; see `@skill:codemode-how-to-plan`.
- Optional: when the same missing or ambiguous criterion pattern recurs across goals, propose one Definition of Done improvement to the person with the observed evidence, the exact change, how to inspect it and how to reverse it. Never edit active criteria yourself.
