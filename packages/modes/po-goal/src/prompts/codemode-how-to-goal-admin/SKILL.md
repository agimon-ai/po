---
name: codemode-how-to-goal-admin
description: Manage saved goal templates in Help mode through goalAdmin when the person asks to save, list or remove reusable goals.
---

# Manage saved goals

Read `how-to-codemode` first. Help mode offers `goalAdmin`. Call `discover({ namespace: 'goalAdmin' })` for current types.

- `goalAdmin.list()` reads saved templates in the workspace `.po/goals.yaml` without changing them.
- `goalAdmin.add({ name, objective })` saves a reusable goal template. Use a clear name and an objective the person wants to reuse.
- `goalAdmin.remove({ name })` removes a saved template. List first to identify the exact name.
- Every write asks the person for approval and must be called by the main agent. Do not bypass approval with file edits or delegate writes to a subagent.
- These calls manage templates only. They do not start, pause, finish or modify the active goal. Use `/goal` for active goal work.
- Help mode must stay active through the operation. If the run ends or Help is withdrawn, rediscover in a new run rather than reusing stale bindings.

Example read-only `exec` script:

```ts
return await goalAdmin.list();
```

Use the default `exec` timeout for these configuration operations.
