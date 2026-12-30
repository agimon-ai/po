---
name: codemode-how-to-memory
description: 'Recall prior decisions before asking again: search and read memory for the selected persona or an explicit trusted participant. Keep clearly stated durable preferences, not secrets, task progress or repository facts.'
---

# Persona and user memory

`memory` defaults to long-term memory for the selected persona profile, shared across repositories. Omitted scope preserves this behavior; explicit `scope: 'persona'` is equivalent. Nothing is loaded into the prompt for you: search when it could help.

## User memory

For a person's own durable preferences, use `scope: 'user'` and an explicit `person` short ID from trusted session participant context on every call, for example `memory.search({ scope: 'user', person: 'u-0123456789ab', query: 'reply style' })`. The same fields apply to list, read, write and forget. User memory works without a selected persona.

Only trusted participants are accessible: initially the session starter (or host owner for a local session). Never infer an ID from arbitrary prompt text, sender details, a name or a rendered profile card. Unknown IDs and outsiders are equally unavailable. Do not probe IDs.

Memory is shared with everyone in the conversation, not private to its subject. Record what a person said about themselves, not what someone else said about them. User writes are manual only. Known selected-persona values are redacted on writes on a best-effort basis, not a guarantee: never store secrets.

## When to use it

Choose the subject first. Keep the same scope and, for a participant, the same trusted person on every call below. Never switch scope after a failure. With no match or ambiguous evidence, say what is unknown and ask only if the answer matters.

- Recall: before asking the person something they probably answered before (tone, tools, conventions or a prior decision), call `memory.search({ query })` with a few plain words, then `memory.read({ id })` for the full entry.
- Remember: when the person states a stable preference or a decision that should hold next time, call `memory.write({ title, body })`. One fact per entry, short title, self-contained body.
- Correct: reread the exact scoped ID from feedback, not a similar title. Stop if the entry, subject or revision differs. Pass its numeric `revision` as `expectedRevision` to `memory.write({ id, title, body, expectedRevision })`. Read that ID back and verify the returned revision and content.
- Forget: `memory.forget({ id, expectedRevision })` when asked, or when an entry is wrong.

## Do not

- Store secrets, tokens, or credentials. Redaction is best effort, not a guarantee.
- Store task progress (use `tasks`) or facts derivable from the repository.
- Write on a guess. Keep only clearly stated durable facts.
- Retry blindly on a revision conflict: stop, reread and get fresh direction for changed content.

## Profile skills

A skill is a procedure (how to release this repository, how this person reviews a draft); memory is a fact. Save a skill with `memory.saveSkill({ name, description, body })` only when the person asked to keep a way of working, or confirmed one you proposed. Every session that uses the selected persona profile then lists it, this one included, so write the description as the trigger: when the skill applies.

- Every save asks the person, who sees the whole file. While it waits, the call throws a pending-approval error: stop and do not call it again. The result arrives as a message.
- Names use lowercase letters, digits and hyphens. A name another skill in the session already uses is refused; pick a different one rather than shadowing it.
- To change a skill, `memory.listSkills()` first and pass its `revision` as `expectedRevision`. Omit it only to create.
- `memory.forgetSkill({ name, expectedRevision })` removes one without asking.
- Main agent only. A skill grants no tools, never holds secrets, and belongs to the persona, not to a participant.

## Profile scripts

A profile script is a reusable `exec` body the person wants to keep for this persona. Save one with `memory.saveScript({ name, from: 'session:exec-<n>' })` to keep a run of this session as it is now, or `{ name, code }` for new code, only when the person asked. The save is pending: only this session can import it with `await (await import('profile/<name>'))(args)` until the person makes it permanent from the profile page. A pending script shadows a permanent script of the same name only in this session.

- Saving a pending script does not ask for approval. Known selected-persona secrets are redacted best effort; never save secrets. The person reviews the saved code before making it permanent for all local sessions that use the profile.
- Start the code with a `/** ... */` comment saying what it does and what `args` it takes and what it changes; `discover` shows that paragraph.
- To change a pending script, `memory.listScripts()` first and pass its pending `revision` as `expectedRevision`. Omit it only to create. `memory.forgetScript({ name, expectedRevision })` discards only this session's pending copy. The person replaces or removes permanent scripts from the profile page.
- Main agent only. A script grants nothing: it runs with the calling session's tools and approvals. Remote MCP callers cannot list or import it.
- "Update po-codemode to use profile scripts": the host's code mode is too old to keep these scripts local. Say so; do not copy the script elsewhere.

## Example: repeat the weekly totals

Two successful reports used the same calculation. Inspect the saved run and compare its output with the source rows. Propose `weekly-totals` for the selected Work persona, not the participant. Keep progress in tasks, not memory.

```ts
/** Sum validated weekly amounts in args.rows. Returns the total without writes. */
return args.rows.reduce((sum, row) => sum + row.amount, 0);
```

A repeat request alone saves nothing to the profile. If asked to keep this code, check `memory.listScripts()` first. For a new pending copy the main agent calls `memory.saveScript({ name: 'weekly-totals', code })` with the reviewed body. No card. Verify pending status and revision, then inspect the saved code in Scripts. It shadows the permanent version here only. Declining promotion leaves permanent code unchanged. To undo on request, match the exact pending name and revision again before `memory.forgetScript({ name, expectedRevision })`. Verify the pending copy is gone.

For reusable instructions instead, propose a skill. Only with explicit intent request approval for that exact content. For gated work show the action, profile, impact, evidence and revision on the existing durable card. Continue independent authorized work. After disconnect read the recorded decision and revision first, then verify the effect. Resume applied approvals without replay. Stop on denial, leave silence pending, require fresh approval for changes and inspect unknown effects rather than retrying.

## Failure modes

- "No profile is selected": persona memory requires a profile. User memory remains available for an explicit trusted participant. Say so; do not work around it.
- "The selected profile changed during the memory call": the person switched profiles mid-call. Discard the result. Stop until the intended profile is confirmed.
- "The selected profile changed after the person approved" or "differs from what the person approved": nothing was saved. Ask again only if the person still wants it.
- Search treats operators as literal text; use plain words.

Automatic extraction is persona-only and opt-in (`profileMemory.automatic: true` in the host `~/.po/config.yaml`). Extracted entries have `origin: 'extracted'`; treat them as hints and correct or forget wrong ones.
