---
name: help-how-to-workflow-settings
description: 'Turn workflow recovery edit checks on or off for this host or workspace through the workflowAdmin namespace in Help mode. Use when trusted assistants refuse or skip edited workflows on recovery.'
---

# Configure workflow recovery edit checks

`workflowAdmin` scaffolds workflow skeletons (`scaffold`) and reads or changes `workflows.recovery.checkEdits` in the host or workspace `config.yaml` (`read`, `set`, `reload`). It is available in Normal mode. Load `codemode-how-to-workflow-admin` for approval and conflict handling. Use `discover({ namespace: 'workflowAdmin' })` for signatures.

## What the setting decides

When adoption is permitted and a trusted assistant recovers a failed run and the workflow file was edited since, the recovery restarts at the job that failed (or the one a pending approval, an active repair or `fix.md` names).

- **Off (the default):** the edit is adopted as it is. Jobs the edit added before the restart job do not run; the run log names them. Use this while a workflow is still being written.
- **On:** a recovery refuses an edit that adds jobs before the restart job. Nothing runs and no recovery is spent. Turn it on once a workflow is stable, so a trusted assistant cannot skip a new prerequisite.

In both modes a recovery still refuses an edit that drops the restart job, and a changed workflow while the run has an active repair. The recovery limit, approvals, ownership and role rules do not change.

A workspace value wins over the host's, `false` included. `null` removes a value so the next layer applies. The setting is never portable to the Global tier.

## Order

1. `read()` first. Report `active` (what trusted assistants use now) and `saved` (what the files say) separately.
2. If `reloadNeeded` is true, someone edited a file by hand or on the Settings page. Call `reload()` with verified owner approval to activate saved changes. A clean reload needs no approval. Neither writes files.
3. To change it, call `set({ scope, checkEdits })`. Every write needs verified owner approval. Ask which scope they mean if it is unclear: `host` reaches every workspace on this Po host that sets no value of its own, `workspace` only this repository.
4. Read the result. `saved: true` with `active: false` means the file changed but trusted assistants do not use it yet: say "Saved, but not yet active" with the `error`, and offer `reload()`.

## Mistakes to avoid

- Do not say a change is active from the file alone. A hand edit is not picked up until `reload()` or a host restart.
- When `shared` is false, this host shares no settings: the change reaches only this session. Say so.
- `source: 'unreadable'` means a config file could not be read, so edits are being checked. Fix the file before changing the value.
- Do not turn checks off to get a stuck recovery through without telling the person which jobs will be skipped.
