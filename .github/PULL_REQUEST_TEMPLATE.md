## What this changes

<!-- One or two sentences. What behaviour is different after this merges? -->

## Why

<!-- The problem being solved. Link the issue if there is one: Closes #123 -->

## Checks

Run the applicable checks locally before asking for review. State which ones ran.

- [ ] po-lint preflight on changed files (`lint.check({ files, mode: 'preflight' })` in a Po session)
- [ ] Affected Nx targets pass: `lint`, `typecheck`, `build`, `test`
- [ ] `pnpm fmt:check`
- [ ] Packed-install system tests, if this is a release change: `pnpm nx run-many -t test-system`

## Scope

- [ ] Package boundaries are respected (`packages/core`, `packages/default`, `packages/modes`, `packages/clients`, `packages/expo`, `layers/`, `packages/tooling`)
- [ ] Po-to-Po dependencies stay `workspace:*`
- [ ] Package exports, Pi entries, resources, runtime ordering, and fetched RMUX/RTK payloads are preserved
- [ ] No unrelated changes bundled in

## Risk

<!--
Anything a reviewer should look at twice: a new dependency, a change to the
release workflows, anything that runs on the self-hosted runner, a change to
what Po executes on a user's machine, or a change to the trust boundary
documented in docs/security.md. Write "none" if there is none.
-->
