# @agimon-ai/po-space

Spaces where Po keeps files beyond one session. Session files stay in `@agimon-ai/po-artifact`; a person moves one into a space when they want to keep it.

- **Personal** is always offered while this package is selected. The host owner, or a caller without a principal, keeps the existing Artifacts shelf: an admitted absolute `PO_HOST_ARTIFACTS_DIR`, otherwise `<agent dir>/po-host-artifacts`. Other authenticated people get separate folders under `<agent dir>/po-space/users`, keyed by a hash of issuer and subject. This folder routing does not isolate users who share an operating-system account.
- **Other spaces** come from auth plugins, for example an organization's **Shared** space. po-space knows nothing about accounts or memberships; the plugin that adds a space decides who may use it.

## The `po/space` service

The contract lives in `@agimon-ai/po-core/platform` (`PO_SPACE_CONTRACT`, `readPoSpace`), so packages that use spaces never depend on this package. This package provides it at host level; sessions inherit it.

```ts
const space = readPoSpace(context); // undefined when po-space is not selected
const choices = await space?.spaces(caller, signal); // Personal first
const where = await space?.resolve(caller, 'personal', signal); // { root, key? } or undefined
```

`caller` comes from a verified request or session identity, never from input. Move a session artifact only when the person chooses to keep it. Moves refuse name collisions rather than overwriting a saved file; cancellation after a committed move does not undo it.

## Adding a space from an auth plugin

```ts
context.inject([PO_SPACE_SERVICE], (injected) =>
  readPoSpace(injected)!.registerProvider({
    id: 'shared',
    label: 'Shared',
    async resolve(caller, signal) {
      // Check membership here, on every call. undefined hides the space from this caller.
      return isMember(caller) ? { root: '/srv/po/shared/org-1', key: 'org:org-1' } : undefined;
    },
  }),
);
```

`personal` is reserved. Ids are lowercase, start with a letter, and are unique per host. Set `key` only when other computers reach the same storage, so clients show those files once.

## Page-first workspace and concurrency

Space opens in **Pages** view by default while keeping the literal **Files** view one click away.

- Markdown files (`.md`) render as editable pages addressable via `@space:<id>/<path>`.
- Subpages use the sibling-folder convention (`Plan.md` + `Plan/`), so adding a subpage never invalidates existing `@space:<id>/Plan.md` references. Deleting `Plan.md` removes only the Markdown file and keeps `Plan/` intact.
- Updates send `X-Expected-SHA256` derived from the exact UTF-8 bytes read. SHA-256 locking is atomic across Space-service callers; direct agent filesystem writes are caught via SHA-256 verification on read and save, surfacing non-destructive conflict or missing-file recovery banners instead of overwriting unsaved drafts.

## Verify

With Space and Artifacts selected, choose **Move to a space** on a disposable session artifact and select **Personal**. Expect the file to appear in Personal.

## Development

```bash
pnpm exec nx run @agimon-ai/po-space:build
pnpm exec nx run @agimon-ai/po-space:test
```
