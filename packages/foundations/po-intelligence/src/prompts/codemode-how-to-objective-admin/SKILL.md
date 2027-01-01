---
name: codemode-how-to-objective-admin
description: Set up objectives and the rules for who may change them, and answer decisions that wait for the owner, through the objectiveAdmin namespace in Help mode.
---

# Set up objectives with `objectiveAdmin`

`objectiveAdmin` is available to the main agent of any session in Help mode. The host owner approves every write on one card. Nobody else can.

## Set up a team

1. The org chart comes first. Read it with `sessions.chart()` and change it with `sessions.proposeChart`, as codemode-how-to-session explains.
2. Read what is saved with `objectiveAdmin.read()`, and with `objectiveAdmin.read({ scopeType, scopeId })` for one workspace or position.
3. Ask the person for the organization's number, how it splits, and what each manager may decide alone. Do not guess a target or a rule.
4. Send rules and objectives for the whole team in one `setup`, so the owner approves once. All of it is saved, or none.
5. Call `objectiveAdmin.team(workspaceId)` and do each position's `next` step:
   - `fix-line`: correct its reporting line with `sessions.proposeChart`.
   - `assign`: fill it with a session, also with `sessions.proposeChart`.
   - `add-objective`: add one with `setup`.
   - `trust`: everything else is in place. Ask the person to set that session's role to Assistant in the session menu. You cannot do it for them.
6. Finish when `ready` is true. After an interruption or a declined card, start again at step 5. It reads what is saved, so approved steps are not repeated. Tell the person which positions are not ready and why.
7. If `missing` names `blockers` or `reviewer`, tell the person. Without `blockers` nobody is told what is stuck; without `reviewer` a result needs a supervisor to confirm it. Setup still works.

```ts
const everyWeek = { period: 'weekly', timeZone: 'Australia/Sydney' } as const;
const followUps = {
  measure: 'Verified customer follow-ups',
  unit: 'follow-ups',
  kind: 'count',
  startValue: 0,
  doneCondition: 'The customer replied.',
  requiredEvidence: 'The call or message record',
  window: everyWeek,
} as const;
const total = { ownerType: 'organization', ownerId: 'org', objectiveId: 'follow-ups' } as const;
return await objectiveAdmin.setup({
  reason: 'Ten follow-ups a week, split between two assistants.',
  rules: [
    {
      scope: { scopeType: 'position', scopeId: 'sales-manager' },
      expectedRevision: 0,
      rules: { mayAssign: true, targetChange: { raisePercent: 20, lowerPercent: 0 } },
    },
  ],
  objectives: [
    { kind: 'create', key: total, draft: { ...followUps, target: 10, numberSource: 'children' } },
    {
      kind: 'create',
      key: { ownerType: 'position', ownerId: 'rep-a', objectiveId: 'follow-ups' },
      draft: { ...followUps, target: 6, numberSource: 'own', parent: total },
    },
    {
      kind: 'create',
      key: { ownerType: 'position', ownerId: 'rep-b', objectiveId: 'follow-ups' },
      draft: { ...followUps, target: 4, numberSource: 'own', parent: total },
    },
  ],
});
```

## Rules

The closest scope that sets a rule wins: position, then workspace, then organization. `rules` replaces the whole rule set of its scope, so send the rules you want to keep. `expectedRevision` is the revision you read, or 0 when nothing is saved.

| Rule                                                                                                  | If nobody sets it                  |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `mayAssign`: give objectives to its team without asking                                               | No                                 |
| `targetChange`: raise or lower a team target, in percent                                              | No                                 |
| `report`: to whom, how often, time and time zone                                                      | No scheduled reports               |
| `alerts`: `missed`, `falling` or `blocked`, shown in Objectives and sent to the owner's phone at once | Only decisions that need the owner |
| `moveUpAfterHours`: when an unanswered item moves up                                                  | 24                                 |
| `dailyReview`: each position reviews its day                                                          | On                                 |
| `metrics`: business numbers shared with objectives of this exact scope                                | None. The number is unavailable    |
| `paused`: organization only. Stops new work and keeps everything readable                             | Not paused                         |

A rule never lets a position decide for itself, and allows no tool, file or message.

## Share a business number

`objectiveAdmin.metrics()` lists what installed sources can measure, without any value. Ask the person which number may go to which objective, because the positions that see the objective, and the objectives above it, then see the number. Add `{ objectiveId, sourceId, metricId }` to `metrics` in the rules of the scope that owns the objective. The unit and kind must match. A metric listed without a unit can change its unit at the source, so it is checked at every read and shows `unavailable` when it differs. A count needs a daily, weekly or monthly objective. That objective then takes its number from the source only and refuses claims. Remove the entry to stop sharing: the number becomes `unavailable`, never zero.

If no installed source has the number, a plugin can supply it through `service:po/measurement-source`. @skill:help-how-to-create-plugin has a working example. Until then the objective keeps `numberSource: 'own'` and counts checked or confirmed results.

## Confirm a result that has no supervisor

A number a person entered, such as a weekly figure in another system, counts only after someone confirms it. A supervisor does that with `objectives.confirm`. When there is none, which is always so for a workspace or the organization, it waits in `objectiveAdmin.unconfirmed()`. Show the person the number, its period and where it came from. If they say it is right, call `objectiveAdmin.confirm({ readingId })`; the owner still approves the card. Never call it because a number looks plausible. A number that changes at the source needs a new confirmation.

## Export before an older Po version

An older Po version cannot read the book and shows only profile objectives. Before moving to one, call `objectiveAdmin.exportBook()`; the owner approves it. Write the result to a file in the session artifacts and tell the person where it is. It holds every team's numbers and texts, so do not send it anywhere else.

## Reviews and improvements

- `objectiveAdmin.reviews(positionId)` shows each recorded day as `reviewed` or `missed`, with the position's lessons.
- `objectiveAdmin.outcomes()` says what each newest change led to. `unproven` is not a success. A `dropped` change has a prepared `rollback`: show it, and send it through `setup` only if the person wants it.
- `objectiveAdmin.improvements()` lists requests from managers. Explain one, then make the improvement through codemode-how-to-self-improve with its own approvals. Afterwards close it with `objectiveAdmin.closeImprovement`.
- Turn reviews off with `dailyReview: false` in the rules of a scope. Recorded days stay.

## Answer decisions for the owner

Read `objectiveAdmin.waiting()` and explain each item. After the person says what they want, call `objectiveAdmin.answer` with the item's `decisionId`, `itemRevision` and `digest`. The owner still approves the card. `replaced` means something changed first: read it again.

Outside Help, check @skill:codemode-how-to-profile-objectives for targets and @skill:codemode-how-to-intelligence for evidence. In Help, diagnose findings via @skill:codemode-how-to-intelligence-doctor.
