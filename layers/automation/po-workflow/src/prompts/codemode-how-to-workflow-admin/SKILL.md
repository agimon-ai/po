---
name: codemode-how-to-workflow-admin
description: Scaffold workflow YAML and inspect, change or reload host and workspace recovery edit checks.
pinned: true
---

# Workflow administration

Use `discover({ namespace: 'workflowAdmin' })` in Normal mode. These calls are for the main agent. Explain the target, impact and reason before requesting approval.

## Create a definition

Start with `await workflowAdmin.scaffold({ path: 'automations/check.workflow.yml' })`. The default `dag` is for fixed jobs. Choose `preset: 'child-review'` for independent acceptance or `'dynamic-fanout'` for a list discovered at runtime. Review the generated YAML and call `workflow.validate` before launch. Scaffolding does not run the workflow.

A new repository file needs no approval. Overwriting (`force: true`) or writing to a stored set (`source` other than `'repo'`, plain filename only) needs verified owner approval. The card shows the full diff. Po keeps no backup, so check that nothing in the removed lines is still needed. If either changes, inspect again and request fresh approval. Never retry a conflict by adding `force`.

## Configure recovery edit checks

1. Call `workflowAdmin.read()` and compare `active` with `saved`. A workspace value overrides the host, including `false`. If `shared` is false, report that the change affects only this session.
2. Use `workflowAdmin.set({ scope: 'workspace', checkEdits: true })` to reject edits adding prerequisites before the restart job. Turning checks off can skip those jobs. `null` restores inheritance. Confirm scope before changing the host default.
3. Every write needs verified owner approval. If `reloadNeeded`, `workflowAdmin.reload()` needs the same approval to activate saved settings without writing. A clean reload is a no-op. If files changed since approval, read again before proposing a new change.
4. Verify `active` with another read. Report saved but inactive changes separately. This setting never grants permission to adopt live YAML edits.
