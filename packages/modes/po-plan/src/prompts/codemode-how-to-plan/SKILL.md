---
name: codemode-how-to-plan
description: Save and gather evidence for a plan through the plan namespace in exec. Use in Plan mode to save the plan you presented, or record structured plan decisions; ask for approval with the complete_plan tool.
---

# Use plan

The `plan` namespace exists only while Plan mode is selected, and replaces the `write_plan`, `record_plan_decision`, and `plan_decisions` tools there. `complete_plan` stays a direct tool. Read the base `how-to-codemode` guide for shared `exec` guidance and call `discover({ namespace: 'plan' })` for exact types.

## Save, then review

Present the complete plan as visible Markdown in chat, starting with a meaningful H1 (the filename comes from it). In the same message, right after the plan, save it:

```ts
return await plan.writePlan();
```

With no argument it saves the text you wrote before this `exec` call, so do not paste the plan again. Pass `writePlan(markdown)` only when the plan is not in that message.

After the save succeeds, call the `complete_plan` tool. It queues a durable approval and returns a pending receipt: end the turn there, without polling or calling it again. Po resumes you with the person's decision. Implement only when the result says the person approved leaving Plan mode; otherwise keep planning. Never treat a denied or dismissed review as approval.

## Decisions

Record each real choice the plan makes after saving it, so the person reviews decisions instead of reconstructing them from chat:

```ts
return await plan.recordDecision({
  topic: 'Storage',
  decision: 'Keep decisions in a JSON sidecar beside the plan',
  rationale: 'The HTTP API and complete_plan both read the plan path already',
  alternatives: ['Session custom entries'],
});
```

- Save the plan first; each decision is bound to the plan's current SHA-256 revision.
- Records are append only. To change one, record a new decision with `supersedesId: 'd2'`; the old record stays for history.
- `plan.decisions()` returns every record, the `active` ones not superseded, and the current plan revision. Person corrections from the Plan surface arrive with `author: 'person'`; read them before revising, and do not supersede a person's correction without asking.
- `complete_plan` pins the active decisions into the approval card and the digest of all records into the review. A decision recorded after the review is queued invalidates it: request a fresh review.
- Limits: 64 decisions per plan, topic 200 characters, decision and rationale 4 KB each, 16 alternatives.

## Refusals

- `writePlan` and `recordDecision` are main agent only; a subagent gets an error.
- Every member refuses once Plan mode is off, after the run is cancelled, and for another session.
- Saving changes nothing else and does not approve implementation.

## After approval

When the approved plan carries a `## Goal Definition of Done` section, the handoff starts a Goal with those criteria; prove each one through `@skill:codemode-how-to-goal`. Track the plan's steps as tasks with `@skill:codemode-how-to-task` so progress survives compaction.
