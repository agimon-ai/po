# Po Approval

Asks the person before a tool or code-mode method that declares approval runs in a Po session.

## What it binds

The session service `po/approval` (`PO_APPROVAL_CONTRACT` from `@agimon-ai/po-core/approval`). Po core's gate calls it for any
direct tool or code-mode namespace member that declares `approval: { requirement, describe }`. Without this package
bound, `ask` calls run without asking and `human` calls are refused.

Consumers declare approval through the generic core contract. The shared tool/code-mode gate consumes the
`po/approval` service contract on their behalf; this provider does not inspect plugin names or provenance to admit requests.

## How a call is asked

Asking does not block the agent. A gated call is queued and returns at once with `pending approval` and its approval id
(code mode throws `ApprovalPendingError`; do not retry it). The agent keeps working. While the request is still pending,
the main agent can use the `approval` code-mode namespace to take it back (`approval.withdraw`) or to add evidence for
the person (`approval.attachEvidence`: a note, label and value details, and session artifact files, shown on the card
labelled `Agent evidence`). Adding evidence raises the request's revision, so the person re-checks the card and an
answer given to the older card is refused. Hosts without code mode keep the `approval_withdraw` tool; evidence needs
code mode.

The person answers in the session's Activity rail and on Home (web and native). Both show one request at a time in
the same card: `<source> · Awaiting approval`, the title, the summary, the details, the exact content, files to check,
and **Reject** and **Approve** at the bottom. Above it, `‹ 3 of 27 waiting ›` moves between requests (also ← → on
web), and the count opens a list of every request to jump to. Home shows every session's requests, each with `From
<session> · <workspace>` and **Open session**; the Activity rail shows only its own session's (`waiting here`).
Answering one shows a short outcome line and brings the next into view. Long text starts in a short scrolling box
with **Show all**; on a wide Home the card uses two columns and shows it whole. Reject takes optional feedback for Po
in the card and keeps the draft until the server confirms the decision. A request that changes while open must be
checked again before it can be approved. Each card carries only the bounded text the package's `describe`
returned, never the call's arguments. See the `help-how-to-approval` skill for writing a request. The
session list shows that the session is waiting for the person's approval while any request is pending.

Each new request also notifies the person once (`Approval needed`): a notice in po-web and a native push on paired
devices, from every session including subagents. The body names only the feature asking (`Calendar request`), because
it reaches Apple or Google and the lock screen; the card title, which can name a person's event or file, stays in the
app. A description without a `source` falls back to its title. A notice that cannot be delivered never blocks the
request.

Requests never expire. They live in one machine-wide queue in the host database managed by Po, so they survive restarts. On startup every undelivered `approved` call wakes its
dormant session (at most 4 at once) so it runs once; an ordinary rejection waits until the session next opens:

- `pending`: waiting for **Approve** or **Reject**. Each answer names the card's revision; a stale or duplicate answer is refused,
  and a session can only answer its own requests.
- `approved`: the call runs once, as the main agent, as soon as its session is mounted (Approve revives a dormant
  session; for a workflow step session it revives the workflow session that owns it instead, see below).
- `succeeded` / `failed`: the outcome reaches the agent as a steering message.
- `denied`: the person chose Reject, and nothing runs. The agent is told not to retry the same call unchanged unless
  asked. The person may add feedback (up to 2,000 characters) when they reject; the agent then gets it, labelled as theirs, with a request to revise
  and ask again. Feedback never approves anything, and comes only with a denial.
- `withdrawn`: the agent took back its own pending call; nothing runs.
- `interrupted`: the server stopped while the call was running. It is reported, never replayed.

When a session is no longer live or dormant, its pending or approved cards offer Dismiss to cancel without running.
A code-mode call replays only if its namespace member still declares approval when it runs. The replay's run carries
`approvedCall`, which a script's own run never does, so a member can tell a person's approval from a direct call.

A description may carry `content`: exact text the person approves, shown whole with its whitespace (up to 64 KiB;
longer text is refused, never clipped). Keep it out of the title.
po-browse uses this for browser text a `human` form rule flags.

Execution is at most once. An interrupted call is never automatically replayed. Delivery is at least once: a crash
between message admission and saving `deliveredAt` may repeat the steering message.

## Voice

When a session has exactly one pending request and it is `ask`, Live Voice can read it out and accept a spoken
`approve` or `deny`. `human` requests are answered in the app only.

## Unattended sessions

Host-set `interaction: 'unattended'` does not prevent a foreground main-agent call from queuing a `human` request
through the approval service. This includes workflow and scheduled sessions. The person answers in the originating
session's approval prompt; an approved call executes in that same session and its outcome arrives there as a message.
Approval replays only the saved operation, not the original script or its continuation. Chat permission does not replace
the app decision for the queued request.

Subagents and background `exec` scripts still cannot request `human` approval. Their approved replay would run as the
main agent, so those calls remain hidden or refused. `ask` calls still run without asking in all unattended contexts.
Without a bound approval service, a `human` call is refused and nothing runs.

A workflow job step left idle with only undecided requests parks its run and releases its session. **Approve** or **Reject**
then never revives the step session on its own: the root revives the dormant workflow session that owns it (a live
one hears the change), and that session's workflow reopens the step, where the call runs and its outcome arrives. At
start the root does the same for decisions nothing acted on. `unsettled`, `detachIfPending` and `abandon` exist for
this park and resume.

Absent `interaction` means interactive. Provenance labels stay opaque, and tool arguments cannot change presence.
Queuing approval does not change the session's interaction setting or relax the operation's own safety checks.

## Limits

`ask` is a courtesy, not a security boundary: it is skipped where nobody can answer. Pi tools, Bash and raw code are not
gated.
