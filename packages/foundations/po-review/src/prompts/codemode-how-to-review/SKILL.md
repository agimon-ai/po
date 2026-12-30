---
name: codemode-how-to-review
description: Inspect human-language operation review rules before drafting or acting through the review namespace, and know how to enable code lint when needed.
---

# Operation Review (`review`)

Use the `review` code-mode namespace to inspect effective human-language review rules before drafting emails, messages, comments, or other guarded operations.

## Pre-check rules before drafting (0 LLM calls)

```ts
const matched = await review.rules({
  subject: 'email.send',
  phase: 'before',
  facts: { recipient: 'alice@example.com' },
});
```

- `matched.rules` lists every active rule that will evaluate this subject and facts (with `severity`, `prose`, `escalateAfter`, and `unavailable`).
- `matched.policyReadable` is `false` when the workspace rules file has a syntax/read error (`stale-last-good` or `unavailable`); guarded effects are blocked until the config is readable again.
- `matched.rendered` is `true` when `after`-phase rules also apply after the operation runs.

## Authoring guardrails in plugins

Plugins soft-inject `po/review` (`@agimon-ai/po-core/review`) or `po/review-guard` (`@agimon-ai/po-core/reviewGuard`) in `operation_before` and `operation_after` hooks.

## Reviewers and the Review card

Every reviewer (code, story, goal and future ones) reports through `PO_REVIEW_ACTIVITY_CONTRACT` (`po/review-activity`, session scope) from `@agimon-ai/po-core/review`. Register `{ id, label, escalateAfter, snapshot, subscribe, act? }`, then call `beginRound(reviewerId, fingerprints)` before each automatic follow-up and finish it with `delivered(roundId)` or `released(roundId)`. Send only `ticket.deliver`; `ticket.escalate` and `ticket.capped` mean po-review now asks the person. The same finding escalates once after `escalateAfter` delivered rounds (code 3, goal 2, story never); 6 automatic follow-ups per person turn open one runaway item. Add a reviewer detail view with a `review.detail` data fill.

## Code architecture lint (`@agimon-ai/po-lint`)

Code architecture checks (`lint.patterns`, `lint.check`) live in the `coding` layer (`@agimon-ai/po-lint`). If `lint` is not active in this session, check `extensions.list()` and request `extensions.enable({ layer: 'coding' })`.
