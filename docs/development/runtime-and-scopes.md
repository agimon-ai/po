# Runtime, scopes, and configuration

[Back to Po development](README.md)

This document covers the mechanics behind Po's server scopes, configuration files, ahead-of-time builds, reload policy, lifecycle hooks, and cross-workspace coordination.

## Server scopes and service propagation

Po's server runtime organizes ownership into a three-level tree: **host -> workspace -> session**. Global identity and portable user settings live outside any single server with the identity issuer and do not have a server scope or extension directory.

Each server scope owns a `PoServerScope` and a managed Effect runtime, with one Effect `Scope` per mounted plugin:

- **Downward service propagation:** Services registered on a parent scope propagate to descendants and resolve at the nearest provider. Sibling workspaces or sibling sessions do not receive each other's services.
- **Directional events:** Hierarchical `emit` travels upward to ancestors; `broadcast` travels downward to descendants.
- **Lifetime cleanup:** Background tasks, file watchers, and subscriptions attach to the scope that created them and dispose automatically when that extension or session stops.
- **No OS isolation:** Server scopes are dependency and lifetime boundaries, not operating-system sandboxes. See [Security](../security.md) for containment boundaries.

A session started without a chosen workspace belongs to the host's Default workspace.

## Configuration files and merge rules

Personal defaults live in the host home directory (normally `~/.po/`) and repository overrides live in a workspace's `.po/` directory. Both directories share four files:

- `config.yaml`: runtime policy, model defaults, provider packages, and server reload settings.
- `presets.yaml`: default packages, named runtime layers, and presets.
- `domains.yaml`: plugin discovery and selected skills, helper agents, hooks, and MCP access.
- `profiles.yaml`: persona definitions and session defaults.

Home declarations load before workspace declarations. Each file uses explicit merge rules rather than an unrestricted deep merge:

- In `presets.yaml`, a workspace `default` replaces the complete home `default`. Named layers and presets replace by name, and setting an entry to `null` removes an inherited entry.
- Layers activate in authored order after defaults. Po tracks where each entry came from and deduplicates activation by resolved package identity.
- Presets select runtime layers; domains select guidance and access without installing runtime packages; profiles supply a persona without changing the package graph. Package-owned config stays with its owning package.
- Settings precedence runs from defaults to granted global settings, then host settings, then workspace settings. Global settings hold portable keys only and require an explicit grant to the host. The session starter's settings apply when identified; otherwise the host owner's settings apply.

## Preparing packages with `po sync`

Po installs packages and prepares runtime artifacts ahead of time rather than compiling inline during session startup.

- `po sync` installs configured packages, builds local-path extensions through their own build scripts (without installing their dependencies), and prepares server, web, native, and MCP assets.
- Workspace-declared local builds must resolve inside a trusted workspace, including after symlink resolution. Running `po sync` explicitly from a workspace trusts it for local builds; background sync never grants trust.
- Admission reads prepared outputs. A running host can trigger sync in the background and warn if a workspace opened with unsynced extensions. Set `PO_AUTO_SYNC=0` to disable background sync.
- Run `po sync --check` for a read-only drift check before relying on a new extension.

## Reload policy and package replacement

Server entries load from built output through content-addressed URLs so running sessions retain the exact package builds they started with. Rebuilding an extension never silently mutates active session code.

Updated builds roll into host and workspace scopes at clean checkpoints, and new sessions pick them up on start. The host `config.yaml` `server` block controls reload behavior:

- `watchPackages`: watches local package sources for rebuilds.
- `atomicReload` (default `true`): swaps replaced plugins in two phases so failed updates do not take down running work. Setting it to `false` restores stop-first replacement.
- `targetedReload` (default `true`): reloads only the packages affected by a watched edit and the sessions whose live dependency graph reaches them. Setting it to `false` checks the whole host.

The loader measures package content together with its runtime dependencies. Only a measured revision can authorize a changed host build. Dependency injection partitions shared resources by effective build identity, scope, and declared dependency versions. A mount generation identifies one mount instance rather than its content, so rollback can mount a prior revision again.

Before staging registry writes during replacement, independent stop-first incumbents retire in reverse order so cleanup does not invalidate an earlier snapshot in the same batch. Stopped siblings are restored if the batch aborts.

## Lifecycle events and hook stages

A lifecycle event is a named point where Po invokes registered hooks (such as `session_start` or `agent_settled`). Every event dispatches hooks through five ordered stages, skipping empty stages:

1. `guard`: check admission or block stale work before other handlers run.
2. `prepare`: set up data that main handlers need.
3. `normal` (default): perform the primary work.
4. `settle`: observe updated state after main handlers return.
5. `finalize`: run last, such as checking whether idle shutdown is safe.

Each hook runs at most once per event dispatch. Leave `stage` unset unless a hook must run before or after a whole group; for a single ordering dependency within the same event and stage, declare `before` or `after` with the target hook name. Inspect the effective hook order for any event using `brain.lifecycle({ event })`.

## Multi-workspace coordination and peer discovery

A repository can declare named workspaces and an optional coordination mapping in `<repository>/.po/workspaces.yaml` (personal `~/.po/` does not supply workspace declarations):

```yaml
coordination:
  coordinator: app
  members: [docs, tooling]
```

Repository declarations never admit a workspace or grant coordination authority on their own. The local host owner reviews and approves coordination explicitly through the host API (`GET /api/workspace-coordination` to fetch the current review token, then `PATCH /api/workspaces/{coordinatorWorkspaceId}` with `If-Match` and the admitted member IDs, or `coordination: null` to clear approval).

Once approved on a Node host, the repository coordinator can coordinate member workspace coordinators and cover members without an assigned coordinator, while member workspaces keep their own local coordination. A dormant assignment blocks fallback without waking the dormant session.

Sessions can also discover specialist peers through [Po Brain](../brain.md). A profile opts in by declaring a bounded `peerCapabilities` list of `{ kind: skill | tool, source, name }` entries. Declaring a reference installs and grants nothing. Po Brain distinguishes `configured-for` declarations from `applied-in` evidence of an active capability. To reach a specialist:

1. List reachable peers with `brain.graph({ kind: 'peers' })`.
2. Inspect a capability with `brain.node({ id: capabilityId, kind: 'peers' })` or `brain.related({ id: capabilityId, depth: 1 })` and pick a peer with `applied-in` evidence.
3. Send a question or message to that peer's session address with `network.ask` or `network.send`. Delivery reauthorizes independently.
