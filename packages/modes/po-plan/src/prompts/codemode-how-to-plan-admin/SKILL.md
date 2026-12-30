---
name: codemode-how-to-plan-admin
description: Add, change or remove custom plan modes in host or workspace config through planAdmin in Help mode, with the host owner approving each write.
---

# Manage custom plan modes

Read `how-to-codemode` first. Help mode offers `planAdmin`. Call `discover({ namespace: 'planAdmin' })` for current types.

- `planAdmin.list()` shows what this session's Plan picker offers after `normal`, where each mode comes from, ids past the 30-mode cap (`hidden`), and a read `error` if a file is unreadable.
- Modes merge by id: the person's Global settings (`modes.planning.modes`), then the host file, then the workspace file, a later layer winning. A `global` mode is read-only here: the person edits it in Global settings, and new sessions pick up the change once the host refreshes its copy.
- `planAdmin.save({ scope, id, label, description?, brief })` creates or replaces one mode. `host` writes `~/.po/config.yaml` and reaches every session on this host. `workspace` writes the repository's `.po/config.yaml`, reaches sessions in this workspace, and replaces a host or global mode with the same id.
- `planAdmin.remove({ scope, id })` removes a mode from one file. Removing an override brings back the mode it replaced. A session planning with a removed mode keeps Plan on and plans as normal.
- `planAdmin.reload()` rereads both files after a hand edit and updates every open picker. Po does not watch the files.
- Ids are lowercase letters, digits and dashes, starting with a letter, at most 32 characters. `normal` is built in and cannot be replaced. Label 48, description 240 characters, brief 8 KB.
- A brief shapes how the planner thinks. It cannot lift Plan's limits: Plan stays read-only, saves the plan, and asks the person before implementation. Do not write briefs that try to.

## Approval

- Every write asks the host owner, showing the scope, file, label, description and the full brief, plus the brief it replaces or removes. Draft the brief with the person first, so the approval shows what they expect.
- Writes need the main agent in a foreground run. Do not delegate them, run them in the background, or edit the config files by hand to skip approval.
- If the file changed after the owner approved, nothing is written and the call fails. List again and ask again; do not retry the same call.
- A refused or denied write changes nothing. Report it rather than retrying.

If Help is withdrawn or the run ends, the bindings stop working; rediscover in a new run.

```ts
return await planAdmin.list();
```

## Example: a debug mode

Po used to ship a Debug flavor. A person who wants it back can save this brief as a host mode with id `debug` and label `Debug`:

```text
Understand the reported issue first, then gather only the evidence relevant to it: reproduction attempts, logs, traces, process output and browser console output. Keep verified facts separate from hypotheses, treat unavailable evidence as unavailable, and never invent its contents. Do not claim a verified root cause when reproduction or supporting evidence is missing. The plan must list the verified facts, the open hypotheses and the evidence still unavailable before proposing a fix.
```

## Example: a code review mode

Po used to ship a Code Review flavor. A person who wants it back can save this brief as a host mode with id `code-review` and label `Code Review`:

```text
Review the change, commit range or files the person names. When none is named, inspect git status and the staged and unstaged diffs; ask for the target when there is nothing to review. Trace changed behavior through callers, contracts and relevant tests. Focus on concrete bugs, regressions, security risks, error handling and missing regression coverage, not unrelated cleanup or style.

Present actionable findings in severity order with file and line references, the affected scenario, supporting evidence and a minimal proposed fix. Keep verified behavior separate from inferences from source, and say which checks were not run. Do not invent findings; say so when there are none, and note remaining risks or test gaps. Turn supported findings into a scoped remediation plan with validation steps.
```
