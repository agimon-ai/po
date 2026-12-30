---
name: codemode-how-to-modes
description: 'Ask the person to turn on Help, Plan or Goal mode for this session through the modes namespace, or turn a mode off. Use when a task needs a capability an inactive mode provides.'
---

# Ask to turn on a mode for this session

Some capabilities live in modes the session has not turned on. Help mode adds package guidance, diagnostics and approval-gated admin tools. Plan mode plans read-only. Goal mode keeps working on an objective. Check `modes.list` before telling the person a task cannot be done.

## List

- `modes.list()` returns every mode in this session with `active` and `approvable`.
- `approvable: true` means you may ask for it now. `unavailableReason` says why not otherwise.
- Only modes that opt in can be requested. Computer use is never requestable here; the person turns it on.

## Turn on

- `modes.enable({ id, reason })` asks the person, then turns that mode on in this session only. Main agent only.
- Say in `reason` why the task needs the mode, in one or two sentences. The card shows it (300 characters at most).
- Pass what the mode needs in `arguments`: `{ flavor }` for `plan`, `{ objective }` (and optional `budget`) for `goal`. Help needs none.
- The call returns a pending approval, not a result. Stop and wait: the outcome arrives as a message after the person answers, and the approved call runs once by itself. Never call it again while it is pending.
- An already active mode returns at once without asking.
- If the mode changed after approval, or did not come back within a few seconds of a restart, the call fails. Ask again.
- A result with `switchId` means the switch is still being applied; the mode turns on by itself.
- Help mode does not grant blanket authority: destructive and config writes still ask separately.

## Turn off

- `modes.disable({ id })` turns a mode off with no approval. Main agent only. Do it when the task that needed it is done. Computer Use is different: turning it off ends the person's approved access, so it asks them first. Leave it on unless they want it off.
