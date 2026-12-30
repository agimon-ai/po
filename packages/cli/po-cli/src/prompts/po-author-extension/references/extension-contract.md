# Authoring contract for Po extensions

Use this reference when creating a new extension or checking an existing package against the distribution contract.

## Environment and dependencies

Inside this monorepo:

- Choose the package tier before scaffolding.
- Keep Po-to-Po dependencies as `workspace:*`.
- Use the repository-pinned published versions for Effect, Pi, Vibe-Lint, and other foundation packages.
- Set `sourceTemplate` to `po-extension` and follow the package's inherited Po Lint rules.

Outside this monorepo:

- Use published npm versions for every dependency, including Po packages.
- Match the Pi peer version required by the installed Po release.
- Do not copy repository-only scripts or internal paths into the package.
- Verify the packed tarball in a clean consumer project before publishing.

## Minimum package shape

A standard extension is a public ESM package with an explicit publish allowlist and closed exports:

```json
{
  "name": "@example/po-review",
  "version": "1.0.0",
  "type": "module",
  "files": ["dist", "llms.txt", "README.md", "src/prompts"],
  "exports": {
    ".": {
      "types": "./dist/index.d.mts",
      "import": "./dist/index.mjs",
      "require": "./dist/index.cjs"
    },
    "./extensions/pi": {
      "types": "./dist/extensions/pi.d.mts",
      "import": "./dist/extensions/pi.mjs",
      "require": "./dist/extensions/pi.cjs"
    },
    "./package.json": "./package.json"
  },
  "pi": {
    "extensions": ["./dist/extensions/pi.mjs"]
  }
}
```

Help identity resolution requires the nearest `package.json` to declare an exact semantic version,
including during local development. Every relative resource linked from `llms.txt` must also be in
the publish allowlist. Keep `src/prompts` in `files` when the index links package-owned Help.

Add a root export only when consumers need a library API. Pi discovery still needs a callable default factory at the manifest entry.

Use the canonical source vocabulary and omit unused folders:

```text
src/
|-- constants/   Constant data
|-- types/       Shared browser-safe types
|-- dataTypes/   Shared browser-safe Effect data types and Error subclasses
|-- schemas/     Runtime validation
|-- models/      Mutable state
|-- services/    Logic, including filesystem, process, and network operations
|   `-- review/  index.ts implementation, type.ts service ports
|-- extensions/  Routed host contributions by scope, side, surface, and filename
|-- tui/         Shared terminal presentation when needed
|-- prompts/     Published package-owned Help prompts
`-- exports/     Flat public forwarding files, reusable APIs only
```

Browser-only implementation details should live in `_components` or `_lib` beside their routed frontend contribution. These private folders are not scanned. Use `src/types`, `src/dataTypes`, `src/constants`, and `src/schemas` only for code intentionally shared across sides.

Omit unused folders. There are no controllers, tools, web, adapters, container, commands, or providers roots. Services may perform IO and implement service contracts, but host bootstrapping and native registration belong to the extension helpers. Imports point from extensions to services/models, then schemas, then dataTypes, then types/constants. Use extensionless source imports and omit `/index`.

Use `src/dataTypes/` alongside `constants`, `types`, `schemas`, and `models` for Effect data types (`Data.TaggedError`, `Schema.TaggedError`/`ErrorClass`/`TaggedErrorClass`, `Data.TaggedEnum`, `Data.Class`/`TaggedClass`/`Error`, `Brand`) and `Error` subclasses. Keep `src/dataTypes/` flat with no `index.ts` barrel, no `.edge`/`.native`/`.server` variants, and `camelCase.ts` filenames (`PascalCase.ts` only for single-class files matching the exported symbol). Runtime imports in `src/dataTypes/` may reference only `effect`, `src/constants`, `src/types`, `src/dataTypes`, and browser-safe package exports (no `node:*`, `Buffer`, `src/services`, `src/schemas`, `src/models`, `src/extensions`, or React/DOM; `import type` from schemas or external packages is allowed). `src/types/` must never import `src/dataTypes/`. Keep `Schema.Class`, `Schema.brand`, TypeBox codecs, and `Context.Service` / `defineServiceContract` / `*_CONTRACT` tags in `src/schemas` or `src/services`.

## Plugin declarations and lifecycle

The routed file exports one contribution. Its path supplies the scope, host side, surface, and identity:

```ts
// src/extensions/workspaces/sessions/(backend)/command/review.server.ts
import { defineCommand } from '@agimon-ai/po-core/pluginAbi';

import { createReviewService } from '../../../../../services/review';
import { createReviewCommand } from '../../../../../services/reviewCommand';

export default defineCommand(createReviewCommand(createReviewService()));
```

Use `defineCommand` for portable commands, `defineTool` for portable tools, `defineServerTool` for native headless tools, `defineHook` for hooks (with a stable `name`, one-line `description`, and explicit nonblank `event` literal or omitted `event` to inherit the routed filename), `defineRoute` for APIs, and the matching typed helper (`defineMethod`, `defineChannel`, `defineActivity`, or `defineContribution`) for every other surface. Each accepts the declaration or an `Effect` that builds it. The framework manages registration, dispatch, and readiness: do not call imperative `registerHook` or `registerApi` in routed files, and do not add local retry or polling loops. The generated server plugin (`defineEffectServerPlugin`) and browser plugin group routed declarations by scope. Escape hatches such as `_lib/index.server.ts` are not supported by the generated entry.

The package build is convention-driven:

```ts
import { poExtension } from '@agimon-ai/po-build/tsdown';
import { defineConfig } from 'tsdown';

export default defineConfig(poExtension());
```

Generated `pi.ts`, `server.ts`, and `web.ts` entries live under ignored `generated/`. The build publishes Node host entries and a browser bundle at `dist/extensions/web.mjs`, then synchronizes host metadata in `package.json`. A frontend package uses a root `tsconfig.web.json`; never publish or import a hand-written `src/extensions/web.ts`.

The host opens one Effect `Scope` per mounted plugin, waits for each root's `inject` contracts, builds roots and services, then registers routed contributions. Unmount closes the scope and runs finalizers in reverse acquisition order. Closing is idempotent. Hot reload closes the scope and remounts; a failed reload restores the previous build.

Build state in a root's `Effect` and register cleanup with `Effect.addFinalizer` or `Effect.acquireRelease`. There are no `onStart`, `onStop`, or `onDispose` hooks. Do not create a runtime (general `Effect.run*` calls, `ManagedRuntime`, `Symbol.for` globals), install another plugin, or register a second shutdown wrapper. The `effect-plugin-boundary`, `effect-root-contracts`, and `routed-file-contract` lint rules enforce this. Keep Node-only code in `sync.ts` or in an `X.ts` with an `X.edge.ts` twin. In `src/services` functions only, local coordination may use `Effect.runSync` for bounded zero-TTL `Cache.make` or permit `Scope.close`, and `await Effect.runPromise` with `{ signal }` for `Cache.get` or `Scope.provide` of `takeScoped`. Keep the cache and permit scope local, release on every exit, and never detach work.

Use arrays for fixed tools and modes. Pi supports typed `PiToolCollection` and `PiModeCollection` with `snapshot()` and `subscribe(listener)` when availability changes while mounted. Helpers own subscriptions, cancel withdrawn tools, detach withdrawn mode owners, and follow optional provider replacement. A new tool declaration with the same name replaces the implementation and aborts old invocations. Removed tools retain an unavailable native wrapper.

## Shared providers and Help

Declare a provider's contract with `defineServiceContract<Shape>()('po/x', { scope, description })`, place its implementation in its service folder, and bind it from the root with `services: [defineService(CONTRACT, effect)]`. Consume a required contract with `yield* CONTRACT` after listing it in the root's `inject`; the root rebuilds when the provider changes. For an optional provider, use `scope.follow(CONTRACT, attach)` from `PO_SERVER_SCOPE_CONTRACT` and return cleanup from `attach` so provider replacement retracts stale handles.

The helper already handles optional provider binding for declared `resources`, modes, tool restrictions, and other native contributions. Do not duplicate those registrations in a service plugin or lifecycle hook.

Help contributions use the exact nearest package name. Publish every relative resource linked from the package's H1-led `llms.txt`, and provide `moduleUrl: import.meta.url` in the resources declaration. Help resolves the local index, then an immutable exact-version cache, then a verified exact-version download. Never point the index at unpublished repository files.

## Verification

Inside the monorepo, check changed source files with `lint.check({ files, mode: 'rules' })` before editing and `lint.check({ files, mode: 'preflight' })` after, then run:

```sh
pnpm nx lint <project>
pnpm nx typecheck <project>
pnpm nx build <project>
pnpm nx test <project>
```

Run the packed-install system target when manifests, exports, Pi entries, or published resources change.

For an external package, run its lint, typecheck, build, and tests, then inspect `npm pack --dry-run` and install the tarball into a clean project. Verify Pi discovers the entry, repeated shutdown is safe, and a replaced contract provider does not retain stale registrations.
