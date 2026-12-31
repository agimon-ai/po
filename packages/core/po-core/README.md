# Po core

The Node server binds `po/resource-manager` at host scope. Its `snapshot()` uses CPU time deltas across all cores and available RAM, cached for two seconds. CPU pressure starts at 90% and clears below 70%. Low memory reserves 10% of RAM (2 to 4 GiB) and clears above 1.5 times that reserve. Pressure limits new work without revoking active permits. Missing measurements restore fixed defaults. At 2 GiB available, new heavy jobs queue but code mode stays available until available RAM exceeds 2.5 GiB. On hosts smaller than 4 GiB the floor is half the usable RAM.

Shared runtime systems and contracts for Po hosts and extensions. The distribution composes them; feature packages own policy. Importing a contract must not activate its provider.

Main/child systems own agent lifetimes, the kernel owns contribution selection, server adapters own APIs/transports, and browser contracts live under `web`. Public `src/exports` files forward symbols from their owners. The retained Pi compatibility host supports third-party packages/providers; it is not a Po terminal-UI authoring surface.

## Server packages and reload

A server package can be **built**, **selected** and **serving** at different times. Sync prepares artifacts. A host decides which packages a scope may use. Only a successful publication changes the serving graph. A changed file or a matching package name is not an approval.

| If you are working on...                                          | Start here                                                                                                                   |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| An extension's required or optional services, handlers or cleanup | [Plugin declarations and lifecycle](https://github.com/agimon-ai/po/blob/main/packages/core/po-core/docs/plugins.md)         |
| How a host admits a package and replaces a running generation     | [Reload and admission](https://github.com/agimon-ai/po/blob/main/packages/core/po-core/docs/plugins.md#reload-and-admission) |
| Atomic publication, dependency leases or reactive data revisions  | [Po DI](https://github.com/agimon-ai/po/blob/main/packages/core/po-di/README.md)                                             |

`po-core` owns the server scopes and the capabilities each plugin receives. `po-di` supplies the Effect primitives used to publish and retire generations. `po-build` and the CLI own artifact preparation and snapshot validation. A filesystem write is not part of an in-memory Effect transaction.

### Sharing a resource across plugins

Use `defineSharedResourceContract` and `defineSharedResource` from `@agimon-ai/po-core/pluginAbi`. Put the contract in the provider's public contract module. The host root owns the only factory. Export a narrow capability, not a signed-in browser, credentials, or shutdown controls.

```ts
const Render = defineSharedResourceContract<Renderer>()('example/render', {
  description: 'Render isolated previews.',
  concurrency: 4,
  maxWaiters: 64,
  idleMs: 60_000,
});
// Provider host root: services: [rendererService]
const rendererService = defineService(
  Render,
  defineSharedResource(
    Render,
    Effect.acquireRelease(openRenderer, (renderer) => renderer.close),
  ),
);
// Consumer root: inject: [Render]. Scope each job, not the entire session.
const preview = Effect.gen(function* () {
  const pool = yield* Render;
  return yield* Effect.scoped(Effect.flatMap(pool.acquire, (renderer) => renderer.preview));
});
```

One provider generation shares one lazy instance, not a separate process per permit. Use concurrency 1 for exclusive use. An interrupted wait releases its place when the job scope closes. Excess requests fail rather than queue indefinitely. With no idle timeout the last release disposes the instance. Reload and removal fence the old binding and let borrowers drain. Use a separate contract or explicit authority partition for incompatible identities.

## Session collaboration

`@agimon-ai/po-core/headless` exports the host-bound Effect contracts `PeopleJournalStore`, `HumanAttachmentStaging`, `HumanAttachmentStore`, `ParticipationStore` and `AccessEpochGuard`. Hosts bind these separately from assistant history and workspace files. Importing them installs no provider.

Headless hosts bind optional room, delivery and consult handlers through `ConnectionAccess.collaboration`. Each requires a verified actor and explicit current, read and interaction checks. Session ownership and host administration are independent grants. External mirrors are read-only; use the authoritative host for collaboration and receipts.

## Migration contributions

Declare a host `model/<name>.sqlite.server.ts` entry for each model. To support PostgreSQL, add a matching `<name>.postgres.server.ts` for every model. The build writes `poServer.migrations` version 2. Hosts load only the selected dialect’s model and migration modules from admitted packages, without mounting plugins. See the `@agimon-ai/po-db` README.

## Removed compatibility imports

The core split removes deprecated `@agimon-ai/po-core` subpaths. Update extensions before upgrading:

| Removed subpath                                                                                                                                       | Migration                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `./main`                                                                                                                                              | Use `./headlessSessionManager` for session management or `./testing` for test helpers.                                          |
| `./typesContextApi`                                                                                                                                   | Use `./contextApi`.                                                                                                             |
| `./contextDetailStore`, `./transitionClassifier`, `./transitionCoordinator`                                                                           | Use the corresponding helpers in `./testing` in tests. The internal service APIs are no longer public.                          |
| `./executionBudget`, `./logSinkTelemetry`                                                                                                             | Use `@agimon-ai/po-host-node/executionBudget` and `@agimon-ai/po-cli/server`, respectively.                                     |
| `./historyOwnership`                                                                                                                                  | Use `@agimon-ai/po-persist/historyOwnership` for managed history. Legacy Pi and JSONL history ownership is no longer supported. |
| `./bundlePublication`, `./bundlePublicationWorker`, `./moduleResolution`, `./nodeHost`, `./runtimePackages`, `./webCompositions`                      | Use `@agimon-ai/po-host-node` (and its subpaths) for Node host adapters and bundle publication.                                 |
| `./headlessServer`, `./machineApi`, `./runtimeLogSinkTelemetry`                                                                                       | Use `@agimon-ai/po-cli/server` for CLI headless server, machine API, and runtime telemetry.                                     |
| `./childProcess`, `./delegation`, `./inputTemplate`, `./readiness`, `./mcp`, `./narration`, `./remoteContract`, `./transition`, `./runtimeTransition` | Import from their owning packages (`po-session`, `po-team`, `po-config`, `po-mcp`, `po-voice`, `po-remote`, `po-mode`).         |
| `./webTesting`                                                                                                                                        | Use `@agimon-ai/po-web-dashboard/testing` for `renderPlugin` and shared web test fixtures.                                      |
| `./askUser`, `./contextDetail`, `./json`, `./kernel`, `./runtimeToolNames`, `./toolNames`, `./toolOverrides`                                          | No direct replacement. Stop importing these internal helpers and contracts (including root `askUser` exports).                  |

## Extension and host contracts

Use [Plugin lifecycle](https://github.com/agimon-ai/po/blob/main/packages/core/po-core/docs/plugins.md) for the low-level generated-host contract and [Architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for normal routed authoring.

`defineHook` requires an authored kebab-case `name` and a one-line `description` of the handler's effect and conditions. Add both when rebuilding an older plugin. Existing compiled hooks still load; Brain reports missing metadata instead of inferring it.
Hosts supply explicit platform, environment, home, storage, and scope capabilities. Feature runtime code uses injected `po/*` services rather than ambient process configuration or host-only filesystem APIs. A service provider owns initialization and cleanup; consumers declare their dependencies rather than importing a selectable implementation.

For retryable bookkeeping, use the optional headless session capability `appendCustomEntryOnce(type, data, requestId, conversationId?)`. It commits an ordinary custom entry and a conversation-scoped receipt together, including while a turn is running. Retry with the same type and serialized JSON to get the original entry ID. A conflict fails without a new entry. For delayed writes, persist the session’s live `conversationId` with the payload and pass it on every attempt. Navigation can then leave the copy on the original branch without writing to the new branch or to a child. No input is admitted; existing custom projectors still apply. If the capability is absent, retain the pending write rather than falling back to an unkeyed append.

On the main lane, internal `steer` and `followUp` messages admitted during `agent_settled` share one successor run. Each queued message is persisted and keeps its own request ID and transcript entry. Hooks may await admission, but must not await the receipt's `settled` promise before returning. Older queued work runs first; a stopped queue retains the batch until resumed. `nextTurn` does not join the batch.

Context resources can set `requestTail: true` for live, memory-only text. The host re-renders it at each request tail, outside the cached prefix and committed transcript. It remains inspectable in the live prompt snapshot, but is omitted from saved context-detail text.

`@agimon-ai/po-core/headless` exports mode conditions (`PO_PLAN_WHEN`, `PO_GOAL_WHEN`, `PO_VOICE_WHEN`, `PO_COMPUTER_USE_WHEN`; `PO_HELP_WHEN` comes from `@agimon-ai/po-core/help`) for declarative `when` gates on resources and code mode namespaces. `@agimon-ai/po-core/codemode` defines the caller contract types: `PoCodemodeEffect` (`read`, `session`, `write`), `PoCodemodeAccess`, and `PoOutputDescriptor` (`{ key, optional?, allowRoot?, format? }`) for output path arguments. `PoChildSessionCapabilityCeiling.effects` caps the effects a child session may use. An `operation_before` hook with `failure: 'block'` blocks the call with `hook/blocked` when it throws, instead of failing open.

## Workspace registry

`@agimon-ai/po-core/workspaceRegistry` exports the read-only `po/workspace-registry` contract. A host binds it before serving plugins. `readPoWorkspaceRegistry(context)` returns `undefined` when absent; required consumers must declare that dependency.

- `list()` returns detached records.
- `resolve()` accepts exactly one nonempty `{ id }`, `{ name }`, `{ path }`, or `{ alias }` selector.
- Results are `found`, `missing`, or `ambiguous`; duplicate selectors never silently choose the first match.

IDs are local to one host. Cross-host UI identity remains host-qualified. Free-form metadata belongs to the consuming package, which decides whether it supplies defaults or enforced scope; the registry does not choose credentials or expose sibling services.

Node composition associates `.po/workspaces.yaml` declarations by saved name. Aliases/metadata refresh at composition boundaries and are not duplicated in membership storage. Invalid declarations are reported and omitted without blocking unrelated roots. Renaming a declaration unlinks its previous metadata association. Sandbox records expose identity without reading their folders; edge admission has its own available inventory.

See [Po Config](https://github.com/agimon-ai/po/blob/main/packages/foundations/po-config/README.md#workspace-declarations) for declaration syntax.

## Workflow allocation

`@agimon-ai/po-core/workflow` defines role assignments, effective-graph requirements, profile candidates, versioned allocation evidence, and expected provider identity. Validation checks exact role coverage and same-profile groups; parsing detaches saved evidence. Neither step authorizes execution or proves remote freshness.

Allocation-aware launches require the workspace-bound identity provider's discovery, allocation, and revalidation capabilities. Missing capabilities must block that launch rather than substitute teams, mailboxes, or the launcher's profile. Runtime enforcement belongs to the composition using these contracts.

## Federation destination boundary

`@agimon-ai/po-core/packageApi` exports portable API contracts, including `PoApi`,
`PoApiCaller`, `PoApiContext`, and request receipt types, with helpers for reading
caller stamps and mount paths. It does not provision the host's SQLite-backed stores.
Inject SQLite through `po/sqlite` where a composition needs it. Preserve live nonces
and persisted pause state; refreshing refused work requires renewed authority, not an
automatic fallback.

The Node remote runtime composes pinned issuer/host/device authority and sealed transport. Enrollment and claim bind account keys separately from host-scoped reconnect/biometric keys. Dispatch uses verified principal, org, device, and calling-host/grant stamps, never caller-provided headers. Workspace authorization, roster trust, current revocation, and single-use replay protection remain destination responsibilities.

A contract or successful signature check alone does not prove a host composed the required authorization boundary. See [Security](https://github.com/agimon-ai/po/blob/main/docs/security.md).

## Settings and person profile blocks

`readPersonBlock` preserves the distinction between a missing profile and explicit blank fields. `withPersonBlock` refuses flow-style root documents rather than reformatting unrelated YAML; those documents can be edited in Global settings instead.

Settings panels may declare `localOnly: true` to hide a panel when Settings is served from the signed-in account site (Po Cloud), whose host cannot serve it. Desktop and self-hosted web hosts still offer these panels.

## Token counts

`@agimon-ai/po-agent/tokenCount` exposes `loadTokenCounter()` and `TOKEN_ESTIMATOR`.
Node loads `gpt-tokenizer` lazily; edge builds use the vocabulary-free `estimate`
counter. `@agimon-ai/po-agent/tokenEstimate` exposes the shared `estimateTokens()`
heuristic for synchronous budgets. Counts remain estimates, not provider billing.
