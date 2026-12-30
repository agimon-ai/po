---
name: help-how-to-environment
description: Maintain po-environment, the host environment-profile service other Po plugins resolve through the `po/environment` Effect contract, its Settings panel and its per-session switch.
---

# Maintain po-environment

## Boundaries

- The host environmentStore owns migrations, catalog revisions and session generations. Default is permanent. A host preference is not a session override. Never reuse a retired ID.
- The session contract exposes current selection, subscribed changes, caller-scoped declared settings and brokered credential use. Never expose raw credentials to code mode.
- Keep environment.status() read-only. Only a person switches sessions. The Help-only environmentAdmin namespace uses durable owner approval for catalog and declared nonsecret setting writes. Replay checks Help, the main caller and the exact reviewed state. Keep catalog and setting revision checks in the write transaction.
- environmentGrants persists exact explicit-access requests. Only a matching owner-approved grant may authorize access outside normal lookup. Re-read generation and grant state at dispatch. Denial, expiry or revocation must not trigger fallback. A pending or active grant blocks retirement of its target and actual source.

## Checks

```bash
pnpm exec nx run-many -p @agimon-ai/po-environment -t lint typecheck test-unit build --output-style=static --excludeTaskDependencies
```

Stories: `Environment/Settings` and `Environment/Session switch`.
