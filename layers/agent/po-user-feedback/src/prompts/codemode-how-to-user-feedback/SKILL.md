---
name: codemode-how-to-user-feedback
description: Ask structured questions once, keep working, and receive answers later as messages.
---

# Feedback

Use `feedback.ask({ questions, expiresInMinutes? })` when the person's preference would help. Ask once and keep working. With an available workspace coordinator, or an approved Org Chart reporting edge when that seat is vacant, this returns `{ id, route: 'manager', text }`. The manager replies through Network. Network requests do not use card expiry or withdrawal. Without an explicit manager, the person receives a card and the receipt is `{ id, expiresAt, text }`. Neither route replaces required owner approvals. The answer, decline or expiry arrives later as a steering message. Never poll or sleep waiting for feedback.

Ask 1 to 4 questions. Each needs a `header` (max 16 characters), a full `question` and 2 to 4 `options`. Each option needs a `label` (max 60 characters) and a `description`. Keep labels to a few words. Put reasoning, recommendations and trade-offs in `description`, not `label`. Optional: `multiSelect` on a question, Markdown `preview` on an option. Do not add Other, the card supplies custom text.

```ts
return await feedback.ask({
  expiresInMinutes: 120,
  questions: [
    {
      header: 'Round 10',
      question: 'How should I handle the 16 review blockers?',
      options: [
        {
          label: 'Split the work',
          description: 'Recommended for faster review. Fix 11 now and track the other 5 separately.',
        },
        { label: 'Revise everything', description: 'Fix all 16 before requesting another review.' },
      ],
    },
  ],
});
```

`Invalid feedback question parameters` means nothing was sent. Fix the reported fields (indices start at zero) and retry the corrected call.

When you are blocked and need a decision, call `feedback.ask` with `blocker: { action, impact?, tried?, evidence?, decision }`. `action` and `decision` are required; each text is at most 300 characters and `tried` holds at most 5 short items. The card shows these as `Blocked`, `Impact`, `What was tried`, `Evidence` and `Decision needed` rows above the first question, so the person can decide from the phone without reading the transcript. Never put secrets in a blocker. Only the delegation authority nominee can use `approval.escalate` for guidance. Neither route grants execution approval.

For a dormant supervisor, keep ownership in place. Pause only the affected task and continue unrelated work. To request a durable decision from the person use `feedback.ask({ questions, escalation: { taskId, dispatchKey, dormantSeatWorkspaceId, action, impact, evidenceRefs, expiresAt } })` with the numeric task ID, 1-5 evidence references and a future epoch-millisecond deadline instead of `expiresInMinutes`. With a blocker repeat its exact action and impact. Expiry or a reply never authorizes execution.

An ordinary blocker has no deadline, so `expiresInMinutes` is refused. It returns `{ id, revision, route: 'blocker', waitingFor, text }`. If you hold an org chart position it goes to your supervisor, moves up one position after each 24 hours of silence and ends at the owner. It ends only when someone answers or declines it, you withdraw it with a reason, or its objective closes. Silence never approves, and no outcome authorizes the blocked action. When the action or evidence changes, pass `updates: id` with the full new blocker: earlier answers no longer count and everyone is asked again. If it holds up an objective, add `objective: { ownerType, ownerId, objectiveId, revision }` from `objectives.book()`; the blocker then ends when that objective does. Repeat it with `updates`. If lasting blockers are unavailable the call fails and nothing is saved.

`feedback.blockers()` returns `raised` (yours) and `waiting` (your position must decide). Decide a waiting one with `feedback.answer(id, revision, [{ questionIndex: 0, kind: 'option', answer: 'Yes' }])` or `feedback.decline(id, revision, reason)`. Decide only what your position may decide; otherwise leave it and it moves up.

The deadline defaults to 10 minutes from saving, clamped to 1 to 1440 minutes. Non-finite deadlines are refused. If a question expires, continue with your best judgement. A declined question needs no repeat ask. Po's idle check may raise a card for you when you stop waiting on the person; its outcome names your message it was about, and after a decline or expiry the idle check does not ask again until the person writes.

Use `feedback.pending()` only to inspect your outstanding questions when useful, never as a polling loop. If you answer a question yourself, `feedback.withdraw(id)` removes it; pass the id string from `ask`, not an object (`feedback.withdraw(receipt.id)`). A blocker also needs a reason: `feedback.withdraw(id, reason)`. No answer arrives after withdrawal. An aborted exec does not withdraw a saved question.

Only the main agent in a foreground call can ask. Another session, subagents, background exec, and autonomous Voice are refused. During autonomous Voice, narrate instead. Without code mode, direct `ask_user_question` and `feedback_withdraw` have the same durable behavior where storage is available. Hosts without storage keep the blocking composer questionnaire. An existing store that fails to open reports the error, not a blocking fallback.
