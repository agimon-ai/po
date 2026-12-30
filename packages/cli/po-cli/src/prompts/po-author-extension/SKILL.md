---
name: po-author-extension
description: Create or update a Po extension package inside the Po monorepo or as an external npm package. Use for package layout, Pi discovery entries, Effect plugin lifecycle, lazy services, readiness contracts, package-owned Help, and extension verification.
---

# Author a Po extension

Build the smallest extension that owns one clear capability and follows the host lifecycle already used by nearby Po packages.

## Choose the environment

- Inside the Po monorepo, read `AGENTS.md` and `packages/foundations/po-scaffold/templates/po-extension/scaffold.yaml` before writing. Use the canonical `scaffold-po-extension` definition when it fits, then keep only the folders the capability needs.
- Outside the monorepo, create the equivalent public ESM package manually and depend on published Po foundation packages. Never publish `workspace:*` ranges.

Choose the package tier from the capability, not convenience:

- `packages/core/*` for runtime foundations that must always be present.
- `packages/default/*` for normal distribution features selected by default configuration.
- `packages/modes/*` for optional modes.
- `packages/clients/*` for standalone client-facing processes.
- `packages/expo/*` for Expo config plugins used by native clients. Extensions never go here; ship native UI as `.native` files in the extension's own package.
- `layers/<layer>/*` for selectable layer extensions.

## Choose the service owner

Keep session state, approvals and tool bindings in the session. For an engine safe to share across sibling sessions, set `workspaceBacked: true` in the variables for `scaffold-po-extension`. Omit it for the default session template. See `docs/architecture/workspace-services.md` in the monorepo for ownership and reload steps.

- Inject the workspace contract directly into the session root when possible. If callers need a session facade, give it a distinct contract ID and set `projectionOf` to the injected engine's contract ID.
- Pass immutable inputs or narrow `PoInvocationCapabilities` with the caller's signal per call. Never retain session authority in the workspace engine. Test overlapping calls from two sessions and cancel one without affecting the other.
- Inspect `brain.services()` for the live owner. A session-only layer stays confined to that session even when it supplies a workspace-declared service locally. Reload a local fallback at session scope, not workspace scope.

## Workflow

1. Inspect a nearby package with the same host surfaces and reuse its structure.
2. Put logic in `services/<serviceName>/index.ts`, service ports in `type.ts` and mutable state in `models`. Keep reusable types, schemas, constant data and Effect error types (`dataTypes`) in their named folders, and private surface helpers in `_lib` or `_components` beside their routes. `src/controllers`, `src/tools`, `src/web`, `adapters`, `container`, `commands` and `providers` roots are not used.
3. Author each contribution at `src/extensions/<scope>/(backend|frontend)/<surface>/<name>[.<target>].<ext>`. Default-export one typed define from `@agimon-ai/po-core/pluginAbi` for that surface (`defineHook` for hooks, `defineRoute` for APIs, `defineCommand`/`defineServerTool`/`defineMethod`/`defineChannel` for other surfaces). Do not call imperative `registerHook` or `registerApi` in routed files, and do not hand-write `pi.ts`, `server.ts`, or `web.ts`; `poExtension()` generates them beneath ignored `generated/` and builds the published host artifacts.
4. Use `scaffold-po-effect-service` for a root with typed readiness. Validate the generated entry with `pnpm --filter <package> typecheck` and `pnpm --filter <package> lint`. Put shared scope state in `root.server.ts` with `defineRoot(build, { id, inject, services, readiness })`, where `build` is an `Effect`. Register cleanup with `Effect.addFinalizer` or `Effect.acquireRelease`; the framework owns the plugin's Effect `Scope`, dispatch, hook/API registration, readiness, and disposal. Never call `Effect.run*`, create a `ManagedRuntime`, add local retry or polling loops, poll readiness, or match exact error strings. For in-memory rollback only, pair Effect callbacks `backup(value)` and `restore(value, snapshot)` in the root options or the third argument to `defineService`. Save detached data, never live resources. Omit both for fresh instances.
5. Declare cross-package capabilities with `defineServiceContract<Shape>()('po/x', { scope, description })` and implement them through `services: [defineService(CONTRACT, effect)]`. When metadata reads must stay cold and execution resources must stay lazy, use `defineLazyServiceContract<Loader, Execution>()('po/x', { scope, description })` with `defineLazyService(CONTRACT, { loader, execution })`, and declare prerequisites with `defineReadinessContract`. Read required contracts with `yield* CONTRACT` after listing them in `inject`; read optional ones through `PO_SERVER_SCOPE_CONTRACT` with `scope.resolve` or `scope.follow`.
6. Keep package exports explicit and flat under `src/exports`, with only reusable APIs. If the extension contributes Help, publish `src/prompts/<skill-name>/SKILL.md`, link it from `llms.txt`, and declare its descriptor in `resources` with the exact package name and `import.meta.url`.
7. For frontend contributions, add a root `tsconfig.web.json`, keep routed `(frontend)` files out of the Node project, and typecheck both projects.
8. Run the repository checks or equivalent standalone package checks before publishing.

Read [references/extension-contract.md](references/extension-contract.md) for the concrete package, lifecycle, and verification contract.
