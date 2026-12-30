---
name: help-how-to-approval
description: 'Author Po approval requests: compact summaries, exact content, typed policy, ask versus human, and asynchronous outcomes'
---

# Author approval requests

Use this when a tool or code-mode method should ask the person before it runs. `@agimon-ai/po-approval` binds
`po/approval`; the package declares the policy and the shared gate does the asking. Do not call the service directly.

## Declare a typed policy

Put `approval` on a direct tool or in a code-mode namespace's `approval` map under the member name. Use the same
validator and input shape as the operation itself. For example, a tool that sends one email can declare:

```ts
const approval: PoApprovalPolicy = {
  requirement: 'human',
  resolve: ([input]) => [parseSendInput(input)], // Validate and fill defaults before saving the call.
  describe(input) {
    const { from, to, subject, body, attachment } = parseSendInput(input);
    return {
      source: 'Email',
      title: 'Send one email',
      summary: 'Sends one message from your work account.',
      details: [
        { label: 'From', value: from },
        { label: 'To', value: to },
        { label: 'Subject', value: subject },
      ],
      content: body,
      ...(attachment ? { artifacts: [{ path: attachment, label: 'Attachment to send' }] } : {}),
    };
  },
};
```

Here `parseSendInput` is the tool's validator. The saved send must use those same values and the same attachment
bytes. Recheck mutable targets before acting; if the reviewed scope or contents changed, ask again.

- `ask`: asks when the session is interactive, runs without asking for unattended sessions, subagents and background
  scripts. Use it for reversible or low-risk actions.
- `human`: always queues for the person in a foreground main call; never runs without approval, and is refused for
  subagents, background scripts, or when no approval service is bound. Use it for sending, spending, deleting, or
  anything outward-facing.
- `applies` skips the ask for calls that do not need it (checked at admission only, never on replay). A throw refuses.
- `resolve` returns the argument list that is saved and replayed, so what the person approves is exactly what runs
  (fill defaults, add a review marker). Keep one entry for a tool. `describe` receives the resolved values. Use those
  values instead of looking them up again. If `resolve` throws, nothing runs.

## Write the card

Home and the Activity rail show one request at a time in a card holding every field below, with Reject and Approve at
the bottom, and a `3 of 27 waiting` count that opens the list of every request. Write for that:

- `source` (40 chars): your feature's name in one or two words, such as `Calendar` or `Browser`. The card and the
  request list read `<source> · Awaiting approval`. Use the same value for every request your
  feature makes.
- `title` (120 chars): short and plain, shown on the card and in the request list. With a `source`, notifications, push and
  the lock screen show only `<source> request`; without one they show the title. Never put secrets or message bodies
  in it.
- `summary` (600): one or two sentences on what will happen, shown under the title.
- `details` (up to 12 label/value rows, 60/300 chars): the facts a person checks, such as recipient or target.
- `content` (up to 65,536 UTF-16 code units): the exact text being approved, shown whole with its whitespace. Po
  refuses longer text. Do not truncate it yourself or put it in the title or summary.
- `artifacts` (up to 8): relative paths inside the session's artifacts with a label. Never absolute paths, URLs, host
  paths, or file contents. Label what the artifact proves and avoid including unrelated sensitive material.

Show the facts that could change the decision: what runs, who or what it affects, how much it costs, what is shared
with whom, how long access lasts, and what cannot be undone. Include only the ones that apply. For a schedule,
spell out when it starts and how often it runs. For an access grant, name the target, duration and recording scope.

Never describe the call by echoing raw arguments; the person sees only the bounded description.

## Denial feedback

On Reject the person may add feedback (up to 2,000 characters). The agent receives it labelled as theirs, as guidance to
revise and ask again. It is never an approval, and it appears only with a denial. A plain denial means do not retry the
same call unchanged unless asked.

## Asynchronous outcome

Asking does not block. The call returns `pending approval` with an id (code mode throws `ApprovalPendingError`).
Do not retry it, wait in a loop, or re-submit. Keep working; execution success, failure, denial, or interruption
arrives later as a steering message. An approved call runs once as the main agent, from the saved arguments. Use `approval.withdraw` in code mode (or `approval_withdraw` without code mode) to take back your own pending request.

## Mistakes to avoid

- Treating feedback or a chat reply as approval.
- Putting secrets or long text in `title`, or leaving out `source`, which keeps the title off the lock screen.
- Declaring `ask` for an action that must never run unattended.
- Computing different values in `describe` than the call will use; use `resolve`.
- Retrying a denied or pending call unchanged.

See the package README for queue states, Voice, and unattended sessions.
