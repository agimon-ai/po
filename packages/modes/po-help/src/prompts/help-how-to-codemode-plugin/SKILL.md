---
name: help-how-to-codemode-plugin
description: 'Add code-mode support to a Po package: contribute a namespace to exec and discover, replace the direct tool it supersedes, and ship the skill that teaches agents to use it.'
relations:
  - kind: references
    skill: help-how-to-tool
---

# Develop a code-mode plugin

Use this when a Po package should be driven from code mode: a `name` global in every `exec` script, typed by `discover`. A namespace replaces a large multi-action tool with small methods. Keep signatures in `discover`; a script can chain several calls and return only what matters.

## The rule

Every package that contributes a namespace ships a skill that teaches an agent to use it. The namespace carries types and one-line reference. The skill carries judgement: when to use it, ordering, what it refuses and why, and the mistakes to avoid. A namespace without a skill is half shipped.

Package how-to guides have two roles, gated differently. A code-mode guide teaches agents to use a plugin through `exec`. Code mode is always available, so its `codemode-how-to-<plugin>` guide carries `pinned: true`, no `when` gate, and is always active. A namespace offered only in one mode gates its guide on that mode instead: `selfImprove` on `PO_HELP_WHEN`, and the `computer` namespace on the `computer-use` mode condition. Its summary stays in the system prompt, outside the `load_skill` catalog and `search_skills`; the full body still loads by exact name. Read the base `how-to-codemode` guide first. A `help-how-to-<plugin>` guide, such as this one, teaches how to maintain or modify a plugin, and is gated on Help mode (`when: PO_HELP_WHEN`). Help guides and all other skills remain searchable. Never gate a code-mode guide behind Help.

## Start a plugin package

Use `scaffold-po-extension` from `codemode-how-to-scaffold` for monorepo packages, or follow `help-how-to-create-plugin` (`scaffold-po-user-plugin`) to create and enable a private plugin in your own workspace. For an existing package, keep `po-extension/recommended` in the package's `po-lint.config.yaml` under `extends`.

Routed files under `src/extensions/` directly default-export one typed declaration, such as `export default defineRoot(...)`, `export default defineHook(...)`, or `export default defineRoute(...)`. They do not have named exports. The framework manages hook and API registration, dispatch, and readiness through those declarations and the root's `inject`/`readiness` (`defineReadinessContract`): never call imperative `registerHook`/`registerApi` in routed files or add local retry or polling loops. If lint flags a routed file with `no-default-export`, check that the package applies `po-extension/recommended` and reload the lint config. The preset exempts routes from the generic rule and checks them with `routed-file-contract`. Do not fix it by adding a named export or disabling the rule globally.

## Contribute the namespace

- Build the namespace in `src/services/<name>Namespace/index.ts` and register it from the package's session `root.server.ts`. Follow the registry so the package still mounts without code mode: inside the root's `Effect.gen`, `const scope = yield* PO_SERVER_SCOPE_CONTRACT; const stop = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => { const registration = codemode.register(source, namespace); return () => registration.dispose(); }); yield* Effect.addFinalizer(() => Effect.sync(stop));`.
- `scaffold-po-codemode` writes this root. It sets `exclusive` and lists what it yields in `inject`; keep both. See [dependency injection and lifecycle](../help-how-to-create-plugin/SKILL.md) for the other root rules.
- `name` is a lowercase identifier that is not reserved (`console`, `image`, `sleep`, `globalThis`). `summary` is one line, at most 600 characters, and appears in `discover()`, so spend it on what the namespace is for.
- `declarations` is TypeScript for `discover({ namespace })`: `declare const <name>: { ... }`, one JSDoc line per member, and a named `interface` for every result. Keep the whole text under 24,000 characters.
- `guide` names the skill that teaches the namespace. It defaults to `codemode-how-to-<kebab name>`; set it when the skill is named otherwise. `discover({ namespace })` opens with it, and Brain draws a `guide` edge from `namespace:<name>` to that skill, reporting a diagnostic when the session does not have it.
- Return structured, JSON-safe data, not printed text, so scripts use fields instead of parsing. Deep-clone what you return so a script cannot mutate shared state.
- `portable: true` only when every member is JSON in, JSON out and safe on the edge host.

## Keep discovery complete

Declare every accepted input shape, required field, literal choice and mutually exclusive option. Use overloads for different call forms and keep each return specific to its inputs. Define every referenced result and nested field in the same declaration string, including optional fields and error variants. Check both `discover({ namespace: 'notes' })` and `discover({ query: 'notes.preview' })`. Fix the declaration, not a working API.

Start with `scaffold-po-codemode`. In a package test, import `assertCodemodeContract` from `@agimon-ai/po-codemode/testing`. Pass the real namespace factory result and matching run for every generated, conditional and access variant. The guard compares bound paths without calling members. Consumer examples compile but never execute; check valid calls and rejected inputs. Supply detached fixtures from safe reads when possible.

```ts
assertCodemodeContract({
  namespace: createNotesNamespace(options),
  run,
  examples: `
    const title: string = (await notes.preview({ id: 'draft' })).title;
    // @ts-expect-error id is required
    notes.preview({});
  `,
});
```

Do not hide known results behind `unknown`, `any`, `object` or an untyped dictionary. For genuinely dynamic data only, add a narrow guard exception such as `exceptions: [{ member: 'list', fieldPath: '$[].metadata', reason: 'Each author supplies arbitrary JSON metadata.' }]`. Paths start at the unwrapped result (`$`); use `[]` for array elements and `.*` for dictionary values. Remove exceptions when the field becomes typed; stale entries fail.

## Declare when and access

- A namespace offered only in one mode declares `when` (for example `when: PO_PLAN_WHEN`; also `PO_GOAL_WHEN`, `PO_VOICE_WHEN`, `PO_COMPUTER_USE_WHEN` from `@agimon-ai/po-core/headless`, and `PO_HELP_WHEN` from `@agimon-ai/po-core/help`). Register it once. The registry hides it while the condition does not match, revokes members already bound to a running `exec`, and starts a new activation generation when it turns back on. Never wrap `codemode.register` and `dispose` in a `subscribeSelection` callback for mode gating; the `codemode-namespace-when` lint rule rejects it. A reconciler that reacts to something other than mode adds a `po-lint-allow codemode-namespace-when: <reason>` comment.
- Every namespace declares `access` (`codemode-namespace-access` warns when it is missing):
  - `caller`: `'main'` (default) or `'any'`. Restricted (bounded) child runs never see or call a main-only member. The host does not narrow live runs or unknown callers, so keep member-level `run.caller` checks.
  - `childScope`: `'honors-run-child'` when members resolve paths and services from the child's root and environment, or `'session-only'` when they act only on shared session state. A subagent sees the namespace only with `portable: true`, `caller: 'any'` and a `childScope`.
  - `effect`: `'read'`, `'session'` or `'write'`. Plan mode and subagent effect ceilings enforce it.
  - `outputs`: `PoOutputDescriptor[]` naming argument keys that hold output paths: `{ key, optional?, allowRoot?, format? }`, where `format` is `'temp-path'`, `'temporary-canvas'` or `'temporary-canvas-png'`. Plan mode allows writes only to the declared temporary formats.
  - `members`: per-member overrides keyed by dotted path, for example a `restart` member that stays `caller: 'main'` with `effect: 'write'` inside a readable namespace.
  - `resolve(memberPath, args)`: host-only hook for namespaces whose effect depends on arguments (such as MCP tool names). It never reaches the isolate.
- See `layers/dev/po-style-system/src/services/designNamespace/access.ts` and `CANVAS_ACCESS` in `po-infinite-canvas` for complete examples.

## Add and inspect prompt guidance

Use `promptGuideline` for a short instruction needed before discovery. Plain strings work. For dynamic text, render only declared scalar values with `definePromptTemplate` from `@agimon-ai/po-config/inputTemplate`. For example, inside the registration callback for a `notes` namespace:

```ts
const render = definePromptTemplate('Use {{ member }} before saving notes.', ['member']);
const registration = codemode.register(source, {
  ...notes,
  promptGuideline: render({ member: 'notes.preview' }),
});
```

Pass the contributing package as `source`. For a namespace assembled from several packages, use `memberGuidance: [{ source, member: 'preview', text }]` for active members. `promptPriority` opts into the short catalog (lower first); `discoveryHint` adds detail at discovery. `eligible` narrows availability, never grants access. Withdrawing a direct tool is not permission to bypass restrictions. Keep standalone instructions on a session context resource, preserving its mode and request-tail settings.

In Help, run this read-only `exec` example. `exec` stays the transport; identical lines share a span and retain every contributor. If the revision changes, read the snapshot again.

```ts
const { snapshot } = await brain.prompt();
const entry = snapshot?.contributions.find(({ owner }) => owner.contributors?.some(({ name }) => name === 'notes'));
if (snapshot && entry) return await brain.promptText({ revision: snapshot.revision, contribution: entry.id });
```

## Bind per run

`bind(run)` builds the members for one `exec` call. Every member must:

- refuse a run from another session: compare `run.sessionId` with the session the package serves;
- honour `run.signal` (`throwIfAborted`), refuse after `run.onDispose` cleanups ran, and re-check the package's own availability before and after the work;
- validate its input at the boundary, reusing the direct tool's validator or schema, and reject with an error that says how to fix the call;
- create the members object with `Object.create(null)` and expose nothing else.

## One code path

Do not copy the tool. Extract its body into a function both call (`runX(store, params, signal)`), so the tool and the namespace cannot drift. Reads that must not lock or write get their own path.

## Run mounted Effects with borrowed host telemetry

Find the pattern in three steps: (1) `discover({ namespace: 'brain' })`, (2) `brain.related({ id: 'help-how-to-codemode-plugin' })` to locate this authoring guide, and (3) load the guide in Help mode. For a working tool and test, render `scaffold-po-effect-service` from `codemode-how-to-scaffold`. `PoInvocation` and `HostTelemetry` are host bindings, not plugin contracts to find in the public backend service list or add to `inject`.

A plugin that imports `PoInvocation` requires at least the first Po host release that exports and binds it. Older Mode A bundles that do not import it still load unmodified on the new host; the existing surface ABI does not change.

- At mount time, capture `PoInvocation` from `@agimon-ai/po-core/pluginAbi` and the services the root grants. Keep the surface's existing Promise or sync contract. In an async handler, call `invocation.runExit(program, { signal })` with the caller signal (for example `run.signal` in a code-mode member). The Effect must have no unresolved service requirements. Use `Effect.scoped` for per-call resources, not a plugin-owned `ManagedRuntime` or `Effect.run*` in runtime source. The host interrupts in-flight work and refuses stale callbacks when their generation retires.
- The invocation borrows the host tracer and loggers. If the root explicitly needs the optional host capability, use `Effect.serviceOption(HostTelemetry)` with `HostTelemetry` from `@agimon-ai/po-contract`. Prefer a span for scaffold-style instrumentation that must not print to the default logger when host telemetry is unconfigured. Use fixed span, log and metric names and only bounded, allowlisted attributes. Never record prompts, bodies, paths, credentials, command output, or raw error messages or stacks. Truncation is not redaction. Do not construct exporters or flush or shut down the host pipeline from a plugin.
- Keep recoverable errors typed with `Data.TaggedError` and classify the `Exit` before adapting it to the public surface. Return success normally; map known typed failures without defects to the existing public shape; treat interrupt-only causes as cancellation only when tied to caller or generation abort. Defects and mixed failure-plus-defect causes get the surface's fixed generic failure, never a success fallback. Keep the raw cause internal, not in public text or exported telemetry, and do not squash it before classification.
- Preserve the existing disclosure rules of the specific surface. For example, portable tools disclose only the text of a genuine `PoProtocolError` and mask other unexpected failures; approval pending is passed through only from the authorized host gate. A matching error name or `_tag` does not confer approval authority. Do not change HTTP status mappings or the distinction between tool results and rejected calls when moving a handler to Effect.

## Withdraw the tool it replaces

When the namespace covers every action of a direct tool, hide the tool while code mode is bound so the model has one surface. In the same `scope.follow` callback that registers the namespace: `const restriction = agent.registerToolRestriction({ excludedTools: ['x'] })`, and dispose it with the registration. Keep the tool for hosts without code mode, and for remote MCP, which has no isolate.

## Show calls with the tool's own card

If the namespace replaces a tool that has a transcript card, record each call so Po Home draws it with that card inside the `exec` card. In the member, after the work, call `run.record?.({ name: 'tasks.upsert', tool: 'task', args, ok, ms, result })`, where `tool` is the replaced tool's registered name, `args` is what that tool would have been called with, and `result` is what it would have returned (`{ content, details }`). Record failures too, with `ok: false` and `error`. Better still, run the call through the tool's own function, as `worktrees` does with `executeRunWorktreeTool`, so the card gets exactly the text and details it already parses. `exec` keeps text blocks only, at most 50 calls, and drops args or details over 16,000 characters. A namespace with no card, such as `browser`, records nothing and its calls simply do not appear.

## Subagents

Subagents borrow the parent's Po tools, `exec` included, and share the session's namespaces: they run under the parent's session id, so the session check in `bind` passes for them and they act on the same objects. Design members for two callers at once: do not assume one agent owns the browser page or task graph. A tool that needs the person to answer, since nobody answers a subagent, or that acts for the main agent itself, sets `mainAgentOnly: true` on its tool and subagents never receive it. A namespace member that must stay with the main agent declares `caller: 'main'` for it in `access.members` and still checks `run.caller` in the member, failing closed unless it is `main`, as `tasks` does for every write while leaving `snapshot` and `list` readable to subagents. Direct tools keep their own guards.

## Bounded runs and large images

An `exec` may run in a bounded QuickJS isolate (`run.bounded` is true, for example on hosts without live objects), which caps each JSON value crossing the boundary at 1 MiB. Never return base64 images in member results there. Call `run.record` with the full result first so the card keeps its details, then strip the image data from the returned value and send each image with `run.emitImage`.

## Review or gate calls with operation hooks

Direct headless tool calls (`operation.kind: 'tool'`) and effectful code-mode calls (`kind: 'codemode'`) share `operation_before` and `operation_after`. Ordinary namespace members in `exec` are wrapped automatically. List only synchronous, non-effectful builder methods in `sync`. A namespace that handles its own dispatch, such as Browse, sets `selfDispatch: true` and runs effects through `run.operation`, including effects on returned live objects. Without a runner, there are no operation hooks. Types live in `@agimon-ai/po-core/operationHook` and `@agimon-ai/po-core/codemode`. Without the source, `brain.operations({ name })` (`codemode-how-to-brain`) returns the hook contract and each operation's args and facts in this session.

- A self-dispatching namespace lists what it emits in `operations: [{ name, summary, args, facts?, fields? }]`, so `brain.operations()` can show it. `args` is the TypeScript of the argument list hooks receive. Keep it in step with the names `run.operation` actually sends.

- Put each hook in its own routed file, `src/extensions/workspaces/sessions/(backend)/hook/operation-before.server.ts` or `operation-after.server.ts`, default-exporting `defineHook<'operation_before'>({ name: 'review-operation', description: 'Review effectful calls before they run', event: 'operation_before', handle(event, context) { ... } })`. Give every hook a stable kebab-case `name` of at most 64 characters and a nonblank one-line `description` of at most 240 characters explaining its purpose. The filename names the event, not the hook identity, and the generated entry registers the hook and disposes it with the package, so the root registers nothing. `scaffold-po-hook` requires `eventName`, `hookName` and `hookDescription` and creates the event-based file, service and test. Its description follows the safe `contractDescription` character set: start with an ASCII letter or digit, then use letters, digits, spaces or `.,;:!?()/-` (no quotes, backslashes or newlines). Match on `event.operation`, and return `undefined` for calls you do not own.
- A routed hook reaches another package's service only through its package's grant. Name the contract in the session root, `defineRoot(Effect.gen(...), { inject: [BROWSE_CONTRACT] })`, then build the hook as an Effect that reads it: `defineHook(Effect.map(BROWSE_CONTRACT, (browse) => ({ ... })))`. The declaration is the grant: the generated entry's compile gate checks it, Brain draws it, the package mounts once the provider is bound and restarts when the provider changes, and a contract the package did not declare fails the build. Never look a service up by name inside a hook.
- A declared contract is required: without its provider the package does not mount. To keep a service optional, read it softly in the root with `scope.resolve(PO_X_CONTRACT)` at use time (or `scope.follow` when it comes and goes) and hand it to the hook through the root value, as po-browse does for `po/artifacts`.
- Find what you can declare with `brain.graph({ kind: 'backend' })` (`codemode-how-to-brain`): a public service's `detail` gives its level and provider, and the provider package exports the contract, or the service name and type to build one. po-browse exports `BROWSE_CONTRACT` from `@agimon-ai/po-browse/contract`: its `bind(run)` wants a run, so a hook passes `{ sessionId: context.sessionId, signal, onDispose }`, collects the cleanups `onDispose` receives, runs them when it returns, and calls `inspect()`, `snapshot()` or `screenshot()` for the page in between. Use `event.facts?.pageId` to read the action’s page, not whichever page is current. That run has no `run.operation`, so the session is read-only: `navigate`, `snapshot`, `inspect`, `screenshot`, `waitFor` and `closeOwnedPages` work; other members throw.
- `event.lint` is the optional `po/lint-review` service (see `help-how-to-lint`). Check `lint.sessionId === context.sessionId` before using it, and pass `context.signal`.
- A before hook returns `block` (refuse; nothing runs), `approval` (ask the person), `args` (patch the arguments), `notes` (lines added to the result) and `meta` (handed to the same hook's `operation_after` as `beforeMeta`). Every block is evaluated before any approval, so an approval never overrides an error.
- `approval: { requirement, pin, describe, heldMessage? }` goes through po-approval. Approve mints one single-use grant keyed by session, hook owner, operation name and `pin`; the agent repeats the exact call, every hook runs again, and the grant is spent. Put the exact target and content in `pin`, and keep screenshots for `describe()`, which runs only for a new approval. A subagent, background script or unattended run gets the call refused rather than a card.
- After hooks see `outcome`, including `pending` for a held approval. Result replacement and after-hook `block` apply only when it is `executed`. Blocking after execution does not undo the call. `exec` reports blocks and after-review failures even when the script catches them.
- A hook that throws fails open, unless the call was aborted. Fail closed yourself with `block` when a rule requires it. `failure: 'block'` (fail closed on throw or timeout) is valid only on `operation_before` and cannot be combined with `bestEffort: true`. A `bestEffort` timeout is logical settlement (fenced context, aborted signal, generation-scoped disable), not physical completion of external side effects, so never opt in correctness-critical prerequisites.
- Give the call in-process helpers when a hook needs them: `recheck(exact)` rereads the target after a slow review, `capture()` reads the rendered result for an after review, `evidence()` saves files for the approval card. They are never persisted.
- Browse emits field-enriched `browser.fill` and `browser.type` operations but does not review inputs by default. Match them in a routed hook and call `po/lint-review` with your subject or inline rules. A fill policy does not decide whether a later submit is allowed. See the local `tests/po-test-hook-browse` smoke plugin.
- Use operation hooks in new plugins. `tool_call` and `tool_result` remain direct-tool compatibility events; they do not fire for an inner `exec` call.
- Rich hook helpers, session root state and callback-based approvals are in-process contracts. Remote Cloud hooks receive only validated JSON data.

## Lifecycle events and hook stages

A **lifecycle event** is a named point where Po calls registered hooks, such as `session_start` or `agent_settled`. A **hook** is one handler for that event. Its **stage** only sets its place in that call order. Every event uses the same order and skips empty stages:

1. `guard`: check admission or stop stale work before other handlers run.
2. `prepare`: set up data the main handlers need.
3. `normal` (default): do the main work, such as publishing a reminder.
4. `settle`: read the updated state after the main handlers return.
5. `finalize`: run last, for example to check whether idle shutdown is safe.

These are not state-machine states. A hook runs at most once per dispatch, not once per stage. For example, `session_tree` fires separately when navigation starts and ends. Check `event.status` to decide whether to act; choosing a later stage does not wait for navigation to finish.

Leave `stage` out unless the hook must run before or after a whole group. For one specific dependency, prefer `after: ['task-sync-due-reminders']` or `before` within the same event and stage. Missing targets are ignored. Ordering waits for handlers to return, not for detached work to finish.

Dispatch is serial by default. Inline decisions, `session_start`, and `operation_after` stay serial. Only independent observers may opt into `concurrent: true`. Ordering grants no capabilities and does not replace background-work holds or readiness gates.

```ts
// Stage barrier example: runs after normal hooks, independent of registration order.
export default defineHook<'agent_settled'>({
  name: 'schedule-idle-check',
  description: 'Schedule idle check after settled handlers finish',
  event: 'agent_settled',
  stage: 'finalize',
  handle: (_event, context) => scheduleIdleCheck(context.sessionId),
});

// Same-stage named-edge example: soft consumer-to-upstream edge within 'normal'.
export default defineHook<'session_compact'>({
  name: 'append-team-roster',
  description: 'Append team roster after task reminders on compaction',
  event: 'session_compact',
  after: ['append-task-reminders'],
  handle: (_event, context) => appendTeamRoster(context.sessionId),
});
```

## Ship the skill

- `src/prompts/codemode-how-to-<plugin>/SKILL.md` with `name` equal to the folder and a `description` that says when to use it. Refer to the base `how-to-codemode` guide for shared execution guidance.
- `resource/codemode-how-to-<plugin>.server.ts` default-exporting `definePackageResource((resources) => ({ name, description, kind: 'skill', pinned: true, path: resources.path(import.meta.url, file), read: () => resources.read(import.meta.url, file) }))` from `@agimon-ai/po-core/pluginAbi`, with no `when`. `file` is the package-relative path of the skill. When the model needs session facts (which servers or tools exist), build them in `read()` from the root's state and append them after the static text; keep the file useful on its own, list names only, sanitize names from external sources, and leave signatures to `discover`.
- A link in `llms.txt`, and `src/prompts` and `llms.txt` in `package.json` `files`.
- Examples in the skill are `exec` scripts. Say which calls change state, which are read-only, and what `exec` timeout a slow call needs (30 s by default, 120 s at most).

## Argument validation and warnings

For read-only queries, normalize unambiguous aliases or harmless extra keys before validation and emit a concise, deduplicated warning through `run.note` showing the adjustment and canonical signature without exposing raw argument values or secrets. Always reject before execution when inputs are ambiguous, canonical and alias values conflict, required identifiers are missing, or mutation options are invalid.

## Check

One test that fails if the logic breaks: the member list, each member named in `declarations`, a foreign session refused, abort and dispose refused, bad input rejected before any work, and one real write. Use `assertCodemodeContract` to verify declarations, runtime bindings, return shapes, and restricted views stay aligned. Then measure the token change: the tool's description and schema should leave the prompt, the summary should enter it.

## Proactive Intelligence Contributors

Plugins that contribute proactive signals, directions, advisory guidance, opportunities, or suppressions should depend only on `@agimon-ai/po-core/intelligence` and register through `PO_INTELLIGENCE_CONTRACT` (`po/intelligence`) in the session root using `scope.follow` with scoped disposal.

- Use `scaffold-po-intelligence-contributor` to generate the typed contributor, session root registration, and unit tests covering freshness, suppression, authorization, cancellation, and bounded output.
- Expose only detached safe metadata in `PublicContributorDescriptor`; never invoke collection or leak private evidence or org names through Po Brain.
- When adding a read-only inspection namespace, declare it in `contributor.inspections` and ship a pinned `codemode-how-to-*` skill so the contributor is discoverable in 3 steps via Po Brain with Help mode off. See `codemode-how-to-intelligence` for details.
