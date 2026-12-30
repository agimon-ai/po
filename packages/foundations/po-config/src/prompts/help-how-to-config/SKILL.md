---
name: help-how-to-config
description: Configure Po runtime settings, workspace declarations and free-form metadata, source precedence, and typed session configuration. Use for config.yaml, workspaces.yaml, plugin metadata lookup through po/workspace-registry, workspace-scoped service contracts, immutable context snapshots, or shared selection transition state. Do not use for defining presets.yaml, domains.yaml, or profiles.yaml.
---

# Author Po runtime configuration

Configure runtime policy in `config.yaml`, declare workspaces in the repository's `workspaces.yaml`, and consume host-provided snapshots through Effect service contracts.

## Workflow

1. Read both `~/.po/config.yaml` and the repository's `.po/config.yaml` before changing effective settings. Under a
   named checkout environment (`po --environment dev|test|staging|local`, so `PO_ENVIRONMENT` is set) both move to
   `.po/<name>`: the host file is `<checkout>/.po/<name>/config.yaml` and each workspace reads
   `<workspace>/.po/<name>/config.yaml` instead of `<workspace>/.po/config.yaml`.
2. Check the `PoConfig` types and parser before adding or editing a field. Unknown keys and invalid values fail early
   everywhere a session reads config. `po sync` is the one exception: it warns about every unknown key, rejected value
   and out-of-scope key, leaves only that field out, and keeps every valid sibling, so one bad key cannot break a
   build. Run `po sync --doctor` (check only, no installs or builds, exit 1 on any problem) or `po doctor` for the
   strict check.
3. Preserve field-specific source policy. Repository settings do not uniformly replace every personal setting.
4. Consume live state through `PO_CONFIG_CONTRACT`: list it in a root's `inject` and read `(yield* PO_CONFIG_CONTRACT).getSnapshot()`, or call `scope.resolve(PO_CONFIG_CONTRACT)` at use time.
5. Treat `settings`, `harness`, `pendingSelection`, and nested values as immutable. Do not mutate or cache a snapshot across session replacement.
6. Route live preset, domain, and profile changes through the transition coordinator. Keep append-only selection and transition entries consistent with the active harness.
7. Keep `process.env` as launcher transport and the controlled live-switch boundary, not as an alternative configuration registry.
8. Verify parsing and merge behavior with Po Config tests, then exercise `po --explain` and a real session when transition behavior changes.

Use the package-owned Preset, Domain, or Profile Help skill when the task is to define an axis in `presets.yaml`, `domains.yaml`, or `profiles.yaml`.

In Help mode, change the repository's `.po/config.yaml` through `selfImprove.propose({ target: 'config', content, gap, rationale, verification })` instead of hand-editing it. The whole file is validated against the config schema, the owner approves the diff card, and the change applies with a session refresh. Undo with `selfImprove.rollback`.

## Hierarchical config for plugins

Config resolves `session > workspace > host > global > defaults`. `global` is the member's portable settings
(cached from the identity issuer) beneath the host file; it is a layer, never a server scope. Each key declares which
layers may set it (`configLayersOf(keyPath)`): host-only keys (`server`, `providers`, `models.tiers`, `wake.*`, ...)
only in the host file, `projectTrust`/`workspaces`/`artifacts` only in the workspace file, portable keys also in
global, and only the session allowlist (`models.defaultTier`, planning, autocompact, subagent and agent model and
thinking, `notifications.idleCheckModel`, `voice.language`) in a session's journal. `models.defaultTier` is the one
`models` key every layer may set.

1. Import from `@agimon-ai/po-config/configStore`. `acquireConfigStore(scope, { prefix, defaultWriteLayer })` gives a
   prefix-scoped facade, for example `acquireConfigStore(scope, { prefix: ['wake'], defaultWriteLayer: 'host' })`.
   `createConfigStoreProxy(scope)` gives the whole store. Both resolve `PO_SESSION_CONFIG_STORE_CONTRACT`, then
   `PO_WORKSPACE_CONFIG_STORE_CONTRACT`, then `PO_HOST_CONFIG_STORE_CONTRACT` on every call, so a held reference never
   reaches a disposed generation, and neither touches `node:fs`.
2. Read with `get(keyPath)` (`{ value, origin, byLayer }`), `effective()`, and `inspect()` (per-layer path, hash,
   writable flag, diagnostics). Follow changes with `subscribe(listener)`.
3. Write with `set`, `unset` or a batch `edit({ layer, edits, expectedHash })`. Every write passes
   `authorizeConfigEdit`: layer scope, session allowlist, trust-gated `review.features`, and mount scope (a session
   writing the host file needs a person's approval passed as `approval: { layer, reference }`). Host and workspace
   writes parse the whole resulting file strictly and check `expectedHash` before committing; a refusal returns
   `{ applied: false, reason }` and leaves the file byte-identical. A read-only host answers `read-only-host`; a
   `global` write without a bound `PO_GLOBAL_CONFIG_WRITER_CONTRACT` answers `global-read-only` with the YAML to apply.
4. Session overrides live in the journal entry `po-config:session-overrides`, so they survive resume and fork on Node
   and the Cloudflare edge, and every `PO_CONFIG_CONTRACT` refresh reapplies them on top of the files.

## Workspaces, metadata and services

Read the repository's `.po/workspaces.yaml` first. Its presence overrides the old `config.yaml`
list, including an empty list; malformed new files are errors. Keep aliases unique within the
file and paths canonically equal to the repository root in this version. Declaration names
carry identity; changing one unlinks metadata from an already-created workspace.

Metadata is a free-form JSON object for other plugins to leverage, not a product-specific
schema. Flat keys and plugin-namespaced blocks are both valid. Each consuming plugin validates
and interprets the fields it uses. Core does not read `products.yaml` or enforce a plugin's
scope. Never store credentials in metadata.

Inject `PO_WORKSPACE_REGISTRY_CONTRACT` (`po/workspace-registry`) instead of parsing files in plugins. Resolve the
current `host.context.workspaceId` and read the returned workspace's metadata. Handle `missing`
and `ambiguous` results explicitly; a shared root path does not identify same-root siblings.

Registry lookup and workspace-scoped services are separate mechanisms. A plugin provides a
workspace-scoped service through `po/server-scope`; other plugins in that workspace and its
sessions consume it with `yield* CONTRACT` or `scope.resolve(CONTRACT)`. The registry exposes detached identity
and metadata records, not another workspace's scope or service instances.

Read [references/config-contract.md](references/config-contract.md) for the runtime and workspace schemas, source merge rules, immutable context, and transition contract.
