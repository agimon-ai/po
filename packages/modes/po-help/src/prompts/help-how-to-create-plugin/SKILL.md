---
name: help-how-to-create-plugin
description: 'Create my own Po plugin without reading Po source, add an Apps menu entry with a rail fill, and learn dependency injection and lifecycle rules. Scaffold, lint, sync and enable a private pnpm plugin with human approval. Also shows how a plugin measures a number for objectives.'
---

# Create your own Po plugin

Create a private plugin in your workspace and turn it on in this session only. You do not need Po's source or a checkout of Po.

1. Use `discover` for `scaffold`, `lint`, `extensions`, and `brain`. Scaffold is built into Po. If lint is absent, name the missing default package (`@agimon-ai/po-lint`) and stop. Do not override an opt-out.
2. Check `pnpm --version` and `po --version`. If pnpm is missing or the workspace uses a flat npm install for this plugin, stop and leave the selection unchanged. Po cannot pin the exact build in a flat npm install.
3. Use `scaffold.list`, `scaffold.preview`, then `scaffold.create` with set `po-extension` and boilerplate `scaffold-po-user-plugin`. Pass `packageName`, `packageDescription`, `commandName` (without `/`), `poVersion` (the installed Po release), and `pnpmVersion`. If the result is `incomplete`, inspect `createdFiles` and the preview before making any further writes. Do not blindly rerun create over a partial package.
4. Implement the requested behavior and check the plugin files with `lint.check`. Use declarative routed definitions (`defineCommand`, `defineHook`, `defineRoute`, `defineRoot`) and `inject`/`readiness` (`defineReadinessContract`) so the framework manages registration, dispatch, and readiness; do not call imperative `registerHook`/`registerApi` or add local retry or polling loops. Fix errors, including unresolved rules. An incomplete result is not clean. Install dependencies in the plugin project with `pnpm install --ignore-scripts`. Never run the generated build script by hand.
5. In the workspace `.po/presets.yaml`, declare a new layer under `layers` with `packages: [./relative/path/to/the-plugin]`. The path is relative to the workspace root. Leave that layer out of every preset and do not change `default.packages`. Do not use `plugins.enable` or `domains.yaml` for a Po package.
6. In the workspace, run `po sync`. It owns the build and checks workspace trust first. If it refuses on trust, stop and ask the person to trust this workspace; do not change trust or build manually. Use `extensions.list` to verify `approvable: true`. If false, report why and stop.
7. In a foreground exec, call `extensions.enable({ layer })`. A lint block means no approval request was raised. Otherwise let the person decide on the saved card, which shows the layer, packages, builds and lint evidence. A disconnect or silence grants nothing. If approval is stale after a rebuild, request a new card, not a replay of the old one.
8. Once enabled, verify that the starter command appears in the session's slash-command picker. To keep the plugin on in future sessions, the person can add its layer to a preset. Do not do that on their behalf.

For a Po workspace extension that needs durable rows, load [help-how-to-db-migrations](../help-how-to-db-migrations/SKILL.md). Declare host `model/<name>.sqlite.server.ts` entries and matching `<name>.postgres.server.ts` entries for PostgreSQL support. Use `scaffold-po-database` with the publishable `scaffold-po-extension` template, not the private plugin above.

## Add a plugin to the Apps menu

Contribute a navigation item to `HOST_SLOTS.rail` (`host:rail` in Po Brain). Follow Calendar: under `src/extensions/(frontend)/fill/`, use `Calendar.rail.web.tsx` and `Calendar.rail.native.tsx` as examples for the platforms you support.

- Web templates group entries under **Apps**, collapsed by default. Outback 3D uses a dock popover. Leave grouping and spacing to the template: do not add a toggle or extra left padding.
- Native shows each entry directly in the drawer. Use `openPage(pageId)` to open the plugin page.

After activation, check `brain.slots()` for your plugin's `rail` fill. This verifies registration, not rendering.

## Dependency injection and lifecycle

Po Lint enforces most of these rules, and its messages point here. Effect is the only runtime: do not use Cordis, inversify, `reflect-metadata`, `extensionFile`, `Context.Tag`, `ServiceMap`, `LayerMap`, `LayerRef`, `Runtime<R>` or `defineServiceTag`.

Before wiring to another plugin, see what it provides with `brain.related({ id })` and `brain.services()`.

### Roots and service contracts

- `root.server.ts` default-exports `defineRoot(build, options)` from `@agimon-ai/po-core/pluginAbi`. `build` is an Effect that runs once per mount. Always set `exclusive: true` or `false`; use `true` when only one instance may own a resource such as a port.
- List each contract `build` yields in `inject`. The package waits for it and restarts when its provider changes. The server scope, server host and package resource contracts and `PoInvocation` need no entry.
- A service other code reads has three parts. Declare the key with `defineServiceContract<Shape>()('po/x', { scope, description })` from `@agimon-ai/po-core/serverPlugin`. A `contract/<name>.server.ts` route at that level default-exports `defineServiceContract(KEY)` from `pluginAbi`. The root implements it with `services: [defineService(KEY, build)]`. Start from the `scaffold-po-contract` or `scaffold-po-effect-service` feature.
- Do not inject an optional service. With `const scope = yield* PO_SERVER_SCOPE_CONTRACT`, call `scope.resolve(KEY)` at each use, or `scope.follow(KEY, attach)` and return a cleanup from `attach`. Do not keep a followed value outside that callback. If requests borrow it, use `scope.followLeased` where the host has it and drop the reference on cleanup.

### Lifetime and startup

- Release what you create with `Effect.acquireRelease` or `Effect.addFinalizer`. Run workers with `Effect.forkScoped`, never `forkDetach`. Do not call `Effect.run*` or create a `ManagedRuntime`; in a handler use `PoInvocation.runExit(program, { signal })`.
- Use stable Effect primitives: `Effect.tx`, `TxRef`, `TxHashMap`, `Semaphore`, `RcRef`, `RcMap` and `Layer.makeMemoMap`.
- One server process runs many sessions, so do not start a browser, dev server, exporter or watcher per session. Own it in the host root and lend it out with `defineSharedResourceContract` and `defineSharedResource` from `pluginAbi`, or create it inside `resources.acquire(key, create, dispose)`.
- State prerequisites with `defineReadinessContract` in `readiness`. Do not poll with timers or wait for session admission during startup. To run queued work, subscribe with `session.onAdmissionReady?.(drain)` and unsubscribe in a finalizer.
- A reload error means a newer instance is replacing yours. Detect it with `isReloading(error)` from `@agimon-ai/po-contract`, not by its message, and do not report it as a failure.
- To keep in-memory state across a reload, add `backup(value)` and `restore(value, snapshot)` to the root options, or as the third argument of `defineService`. Save plain data, never live resources.

### Host access and errors

- Runtime code in `src/` also runs on edge hosts. Get files, shell and databases from injected contracts such as `PO_FS_CONTRACT`, and use the session's `environment` and `homeDirectory`, never `process.env`, `node:fs` or `node:os`. A module that must use Node needs an `.edge.ts` sibling with the same exports.
- A replacement for a standard library module keeps the standard signatures and errors, and rejects unsupported options before changing anything. A Po service that behaves differently is its own contract.
- Error classes use `Data.TaggedError` or `Schema.TaggedError` and live in `src/dataTypes/`, like other Effect data types.

The private plugin depends only on `@agimon-ai/po-core`. If you import `effect` or `@agimon-ai/po-contract`, add it to `dependencies` first: `po-contract` at the installed Po release, `effect` at the version `po-core` uses.

## Offer optional profile metadata

Inside a backend root's `Effect.gen`, offer a browser for one profile without requiring a provider. Import `followProfileEnrichmentHooks` from `@agimon-ai/po-profile` and `PO_SERVER_SCOPE_CONTRACT` from `@agimon-ai/po-core/serverPlugin`:

```ts
const scope = yield * PO_SERVER_SCOPE_CONTRACT;
const registration = followProfileEnrichmentHooks(scope, {
  id: 'example.research-browser',
  enrich({ profileName }, signal) {
    if (signal.aborted || profileName !== 'research') return undefined;
    return { browser: { profileName: 'research', allowedOrigins: ['https://example.org'] } };
  },
});
yield * Effect.addFinalizer(() => Effect.sync(() => registration.dispose()));
```

The helper follows `PROFILE_ENRICHMENT_HOST_HOOKS_CONTRACT`, `PROFILE_ENRICHMENT_WORKSPACE_HOOKS_CONTRACT` or `PROFILE_ENRICHMENT_SESSION_HOOKS_CONTRACT` according to the mounting scope. It stays dormant without a registry. To avoid the package dependency, use `defineServiceContract` from `@agimon-ai/po-core/serverPlugin` with a compatible registry shape and the matching key: `po/profile-enrichment-hooks/host`, `po/profile-enrichment-hooks/workspace` or `po/profile-enrichment-hooks/session`. In `scope.follow`, call `registry.register(hook)`, return cleanup disposing that registration, and finalize the follow stop handle.

Use a unique ID. A narrower scope shadows the same ID until disposal. Explicit configuration wins over hooks. Migrate a legacy `ProfileSource.browserBinding` to a hook and remove the duplicate fallback. Return `undefined` for no contribution and call `registration.invalidate()` when the underlying data changes. Pass the signal to async reads. Enrichment runs before a model turn or browser launch, not at wake or selection. Timeouts and errors skip optional data. Never return raw secrets; provider references require authorization from the active matching provider.

## Connect a number to objectives

A plugin can measure a number for objectives, such as sales from the system that records them. Register a source with `service:po/measurement-source` from `src/extensions/(backend)/root.server.ts`. A source id can be registered only once, so offer it through `po/host-services`: the host then runs one copy, even when several workspaces have the plugin. A session cannot offer it, so the person must add the plugin's layer to the workspace's preset.

```ts
import { PO_MEASUREMENT_SOURCE_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_HOST_SERVICES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { countOrders } from '../../services/orders';

export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    if (host.scope === 'session') return {};
    const stop = scope.follow(PO_HOST_SERVICES_CONTRACT, (hostServices) =>
      hostServices.register(host, {
        packageName: '@acme/po-shop',
        activate: (activation) =>
          activation.scope.follow(PO_MEASUREMENT_SOURCE_CONTRACT, (sources) => {
            const source = sources.register({
              id: 'acme-shop',
              title: 'Acme shop',
              metrics: [{ id: 'orders', title: 'Paid orders', unit: 'orders', kind: 'count' }],
              async read({ metricId, ownerId, start, end }, signal) {
                const amount = metricId === 'orders' ? await countOrders({ ownerId, start, end, signal }) : undefined;
                if (amount === undefined) return { state: 'unavailable' };
                return { state: 'known', amount, proof: 'measured', reference: `orders:${ownerId}:${start}` };
              },
            });
            return () => source.dispose();
          }),
      }),
    );
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    return {};
  }),
  { exclusive: false, inject: [PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT] },
);
```

- Here `countOrders` is your own service. It checks sign-in and access on every read, and returns `undefined` when it is not allowed or cannot tell.
- Return `unavailable` when a number is missing or refused. Never return 0 for it.
- Use `proof: 'entered'` for a number a person typed. It counts only after someone confirms it.
- A `count` is the total from `start` up to, but not including, `end`. A `level` is the latest value, and its `reference` names that measurement, so the same one is never recorded twice.
- Call `source.changed()` when the system reports new data.

Registering shares nothing. The owner approves which objective may use each number. Load `codemode-how-to-objective-admin` to ask for that.

## Lifecycle events and hook stages

A **lifecycle event** is a named point where Po calls registered hooks, such as `session_start` or `agent_settled`. A **hook** is one handler for that event. Its **stage** only sets its place in that call order. Every event uses the same order and skips empty stages:

1. `guard`: check admission or stop stale work before other handlers run.
2. `prepare`: set up data the main handlers need.
3. `normal` (default): do the main work, such as publishing a reminder.
4. `settle`: read the updated state after the main handlers return.
5. `finalize`: run last, for example to check whether idle shutdown is safe.

These are not state-machine states. A hook runs at most once per dispatch, not once per stage. For example, `session_tree` fires separately when navigation starts and ends. Check `event.status` to decide whether to act; choosing a later stage does not wait for navigation to finish.

Leave `stage` out unless the hook must run before or after a whole group. For one specific dependency, prefer `after: ['task-sync-due-reminders']` or `before` within the same event and stage. Missing targets are ignored. Ordering waits for handlers to return, not for detached work to finish.

See [hook examples](../help-how-to-codemode-plugin/SKILL.md) and inspect the applied order with `brain.lifecycle({ event: 'agent_settled' })`.
