# Plugin declarations and lifecycle

Extensions author routed files under `src/extensions/**`. Each file default-exports one typed define from `@agimon-ai/po-core/pluginAbi`: `defineRoot`, `defineTool`, `defineServerTool`, `defineCommand`, `defineServerCommand`, `defineHook`, `defineRoute`, `defineMethod`, `defineChannel`, `defineActivity`, or `defineContribution` for surfaces without a dedicated helper. `po-build` generates the plugin entry under `generated/server.ts` with `defineEffectServerPlugin`. Do not hand-write that entry. Use the [extension guide](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for the folder layout.

Server routes select explicit `host`, `workspace`, and `session` scopes. Each scope is a host-owned `PoServerScope`, and each mounted plugin gets its own Effect `Scope`. Creating or reconnecting a browser client does not create another server plugin instance.

## Declarations

Each define accepts the declaration itself or an `Effect` that builds it. A built declaration may `yield*` the enclosing root's value (`yield* root.tag`) and any contract that root lists in `inject`. Host-specific contributions retain their host's types. Session-only contributions are rejected in server host and workspace scopes.

## Roots and service contracts

`root.server.ts` default-exports `defineRoot(build, { id, inject, services, activities, exclusive, providerOverrides })`. `build` is an `Effect` that produces the value its subtree shares. `inject` lists the contracts the level waits for before building the root; the root rebuilds when they change. `services` lists `defineService(CONTRACT, effect)` implementations the root provides. Set `exclusive` when an external resource allows only one owner, so the old generation stops before the new one starts.

Cross-package capabilities are described service contracts, declared with `defineServiceContract<Shape>()('po/x', { scope, description })` from `@agimon-ai/po-core/serverPlugin`. Read a required contract with `yield* CONTRACT` after listing it in `inject`. For an optional dependency, read `PO_SERVER_SCOPE_CONTRACT` and call `scope.resolve(CONTRACT)` at use time, or `scope.follow(CONTRACT, attach)` to react when the provider appears, changes, or leaves. Contracts resolve at the nearest provider on the host, workspace, session path.

## Lifecycle

Build state inside the root or define's `Effect`. Register cleanup with `Effect.addFinalizer` or `Effect.acquireRelease`; `scope.own(cleanup)` and the stop returned by `scope.follow` attach to the same plugin generation. There are no `onStart`, `onStop`, or `onDispose` hooks.

| Stage   | What the host does                                                                                                                  |
| ------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Prepare | Resolve dependencies and build the candidate's roots, services and handlers in its own scope.                                       |
| Publish | Commit the service bindings and the generation's readiness together. The readiness cell identifies the serving graph.               |
| Serve   | Admit requests against the current generation and its required providers.                                                           |
| Retire  | Stop new admission to the old generation, allow a bounded drain, then close its scope. Finalizers run in reverse acquisition order. |

Closing is idempotent. Repeated closes share one completion and do not rerun finalizers.

## On-demand registration

A retained session candidate is not a running root. For example, a plugin owned by the `tools` layer can remain inactive in preset `coding` until the selection includes that layer. The host calls `installDeferred` with the current selection. Nonmatching demand does nothing. Concurrent matching calls share one activation. A session-local service stays invisible to sibling sessions.

Selection and dependency readiness are separate. If the selected root requires a host service that is not yet available, adding the provider can wake the waiting session without restarting it. The host checks a retained candidate against the current ancestor build before borrowing a layer. Lazy service construction is another boundary: a registered capability can defer building its implementation until first use.

See [on-demand scope tests](../tests/extension/adapters/onDemandScopeTree.test.ts) for concurrent activation, scope isolation, descendant failure and a replacement with 100 active sessions.

## Reload and admission

**A build is not a mount.** For a mutable development package, the CLI snapshots the manifest, declared outputs and shipped resources together. It checks the pinned server graph when present, including local module hashes and static imports. Older packages without graph metadata use the legacy loader. The graph describes dependencies, not permissions. The host still checks the admitted plugin and the source of protected capabilities.

**Replacement normally happens before retirement.** The old generation serves while its replacement is prepared. If validation fails or another publication wins, the candidate cannot replace the serving bindings. After publication, a late cleanup from the old generation cannot withdraw its successor. A failure during probation can trigger rollback. Stop-first cases include an exclusive root, a forward migration, a trust downgrade or disabled atomic reload. Do not assume uninterrupted service or automatic migration reversal in those cases.

**Keep expected failures in the Effect error channel.** A payment timeout returned with `Effect.fail` counts locally, not against an injected pricing provider. Po does not charge a defect already reported by a nested invocation twice. Otherwise, a downstream defect can trip an upstream replacement only when all captured provider paths agree on one generation under probation. This is a conservative inference, not proof of causation.

**Validate persisted state before publishing services.** Rollback does not undo writes to disk or a database. Decode versioned plugin state with Effect Schema before writing or exposing it. If the confirmed build rejects the new format, Po reports the failed restore and leaves the faulty build quarantined. Ship a compatible reader rather than overwriting the newer data.

**Separate executable changes from state changes.** A new executable or a changed required binding can require a rebuild. A change in selection, ownership or trust requires a fresh eligibility check even when the URL is unchanged. Use `scope.follow` for a provider that can change without rebuilding the consumer. On a host reload, use the measured revisions that were approved, not a snapshot URL or a state fingerprint.

**Keep work under an owner.** An ordinary invocation belongs to its request. If a host-managed queue must continue after submission, acquire a separate invocation through `PoInvocation.runExit` with `detached: true` and `awaitPublication: true`, and pass the owner's cancellation signal. This separates the work from the submitting request, not from generation retirement. Use a stable task ID and a persisted outcome receipt when a replacement must recover work. Reconnecting a client is not a reason to start the task again.

For concrete failure cases, see [staged admission and graph publication](../tests/extension/serverScopeStaging.test.ts), [generation gates](../tests/extension/generationGate.test.ts) and [probation recovery across 100 sessions](../tests/extension/pluginProbationRecovery.test.ts).

### Optional in-memory recovery

Rollback normally creates fresh instances. To recover a value, supply both Effect callbacks in the options to `defineRoot` or as the third argument to `defineService(CONTRACT, build, { backup, restore })`. Each root and service opts in independently.

```ts
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import { Ref } from 'effect';

export default defineRoot(Ref.make(0), {
  backup: (counter) => Ref.get(counter),
  restore: (counter, saved) => Ref.set(counter, saved),
});
```

Po calls `backup` before replacement. Return detached, immutable data, not live resources. The incumbent may still serve calls, so later changes are not in the snapshot. A failed or timed-out backup rejects the replacement and leaves the incumbent running.

The candidate starts fresh. If probation trips, Po rebuilds the last confirmed code with its own snapshot, restoring the root before its services and each service before publication. A failed restore prevents publication. Po also uses the snapshot when remounting an incumbent after a stop-first candidate fails. Snapshots are local to the mounted scope, not persistent storage or a way to migrate data between builds. See the [recovery tests](../tests/extension/pluginStateRecovery.test.ts).

## Runtime boundaries

Do not retain session state in module variables. Plugins never create their own runtime: no general `Effect.run*` calls, `ManagedRuntime`, or `Symbol.for` globals. The `effect-plugin-boundary`, `effect-root-contracts`, and `routed-file-contract` lint rules enforce this. In `src/services` functions only, local coordination may use `Effect.runSync` for bounded zero-TTL `Cache.make` or permit `Scope.close`, and `await Effect.runPromise` with `{ signal }` for `Cache.get` or `Scope.provide` of `takeScoped`. Keep the cache and permit scope local, release on every exit, and never start an unowned background task.

For runnable examples, see the [lifecycle tests](../tests/extension/pluginLifecycle.test.ts). From this package directory, run `pnpm test tests/extension/pluginLifecycle.test.ts`.

## Shared tools and commands

Declare portable tools with `defineTool` and portable commands with `defineCommand`, exported from `@agimon-ai/po-core/serverPlugin`. Tool parameters are inferred from the supplied TypeBox schema.

A portable tool receives `execute(input, execution)`. Its execution context supplies `toolCallId`, `cwd`, `signal`, `update`, and `notify`. A command receives `execute(args, execution)` with `cwd`, `signal`, and `notify`. This context exposes only shared capabilities.

Use `executionMode: 'serial'` for serial execution. The server returns an error result for thrown tool errors. Notifications use the server client.

Server methods use `defineServerMethod(schema, handler)` inside `methods: [...]`. This preserves request and response inference before methods are combined into a heterogeneous array. Channels remain factories so each mount gets its own channel instance.

## Modes and host events

Plugin mounting is separate from entering or leaving a mode. Modes may expose multiple actions and may be entered from other features. The core does not impose an activate/deactivate toggle model.

Mode definitions and registration belong to `@agimon-ai/po-mode`. Add `serverModes(owners)` to `services`. These feature helpers attach and detach catalog handles. Owner actions publish their resulting state automatically; external state changes can call `owner.publish()`.

Server agent events use the native `hooks` contribution array, separately from scope lifecycle hooks.

## Package layout and exports

Author named routes under `src/extensions/**/(backend)` and `src/extensions/**/(frontend)`. Use `root.server.ts` for scope state and lifecycle, services for behavior, models for state, and schemas, types, and constants for contracts. Private `_lib` and `_components` folders colocate implementation with one surface.

Flat `src/exports` modules are forwarding-only. They re-export public symbols from their owners without implementing logic or activating providers. `po-build` generates server, web, native, and explicit MCP entries outside `src`; it rejects `.cli.ts` routes. See the repository [extension guide](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions).

Po-owned Pi factories, terminal UI entries, and their public authoring helpers are retired. The retained agent runtime and `services/piExtensionHost` still support third-party `@earendil-works/pi-coding-agent` provider packages from the host config’s `providers.packages` before model selection, subject to `piExtensions`. Provider loading uses installed entries and does not install missing packages. Do not use this compatibility boundary to author Po entries.
