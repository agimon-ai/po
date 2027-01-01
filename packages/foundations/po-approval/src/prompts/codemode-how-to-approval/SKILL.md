---
name: codemode-how-to-approval
description: Withdraw your own pending approval request, or attach evidence to it so the person can decide well, through the approval namespace.
---

# Use Approval

A gated call returns `pending approval` with an approval id (code mode throws `ApprovalPendingError`). Do not retry it. Discover `approval` for signatures, then call it through `exec`. Only the main agent may use it, and only on this session's own pending requests. Hosts without code mode keep the `approval_withdraw` tool and cannot attach evidence.

- `approval.withdraw({ id })` when the call is no longer needed, for example the plan changed or the person asked for something else. `withdrawn: false` means it was already decided, withdrawn or not yours; read the outcome message instead of guessing.
- `approval.attachEvidence({ id, note?, details?, artifacts? })` when the person needs proof to decide: test output, a diff summary, a screenshot, a rendered preview. Attach right after the request is queued, before the person is likely to answer.
- Put files in this session's artifact folder first, then pass their paths relative to that folder. Never absolute paths, URLs, `host/` paths or another session's files.
- Keep evidence short and true. A note is one line of context, details are label and value pairs, artifacts are the files themselves. Mark guesses as guesses. Never include secrets, tokens or personal data the person did not already see.
- Everything you add is labelled `Agent evidence` on the card. It appends only: the request, its exact content and the call's arguments never change. To change what is being approved, withdraw and make a new call.
- Every attachment raises the revision. The person must re-check the card, and an answer given to the older card is refused. Batch evidence into one call instead of many small ones.
- The card holds at most 12 details and 8 artifacts in total, original ones included. Over the limit nothing is added; send less.
- A refusal saying the approval is no longer here, or that evidence can only be added while it is waiting, means it was decided or withdrawn. Stop attaching and wait for the outcome message. A refusal saying it already changed means your two calls raced; read the card state before trying again.
- Nothing here approves or denies. Never ask the person to approve inside chat instead of on the card.
- `approval.escalate({ proposal, target, risk, recommendation, evidence?, idempotencyKey? })` (or direct tool `approval_escalate` when code mode is absent) lets ONLY the main foreground agent currently occupying the chart's single nominated `delegationAuthorityWorkspaceId` seat request an optional, decision-only owner approval card for a risky decision outside required integration gates. Confirm `selfIsDelegationAuthorityNominee === true` in `brain.graph({ kind: 'peers' })` first. Never pass tool names, executable arguments, or scripts. Approval never executes tools or mints grants: the owner's approve (with optional note) or deny (with optional feedback) is delivered back to your session, waking it if dormant. AI-to-AI hierarchy decisions belong in `network.ask` / `network.reply` (@skill:codemode-how-to-network), never in `approval.escalate`.
- For a sleeping supervisor, keep ownership in place. Include taskId, dispatchKey, dormantSeatWorkspaceId, impact and expiresAt (Unix milliseconds) when escalating. Without nomination use blockers.report or feedback instead. Silence or expiry grants nothing. Pause only the affected work and continue unrelated tasks.
- Every artifact referenced at submit, `approval.attachEvidence`, or `approval.escalate` is pinned as an immutable SHA-256 content-addressed snapshot (failing closed if unreadable), so the owner inspects the exact pinned bytes even while your session is dormant.
- To help the owner identify recurring boundary gaps, summarize concrete proposed edits to the relevant workspace's `decisionBoundary` or skill rather than mutating another workspace's metadata.
