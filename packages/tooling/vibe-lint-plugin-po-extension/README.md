# @agimon-ai/vibe-lint-plugin-po-extension

Deterministic Vibe-Lint rules for Po extension packages. Requires Node.js 24 or newer and the Vibe-Lint peer version declared in [package.json](package.json). Rules may change between alpha releases.

## Configure

Use `po-extension/recommended` in Po’s `po-lint.config.yaml`. The plugin declares `@agimon-ai/vibe-lint` peer `0.0.1-alpha.60`; the Po workspace pins `0.0.1-alpha.62`.
For `vibe-lint.config.yaml` and the standalone command, see the [shared Vibe-Lint setup](https://github.com/agimon-ai/po/blob/main/CONTRIBUTING.md#vibe-lint-plugins).

`po-extension/recommended` reports violations as errors, including `po-assistant-terminology`. `po-extension/migration` uses the same rules at warning severity. The plugin reports findings; it does not rewrite files.

## What it checks

- Named files under `src/extensions` declare one contribution through a default-exported typed `define*` helper. Scope, backend/frontend side, surface and platform follow the same scanner used by `@agimon-ai/po-build`.
- Browser code cannot import backend routes. Private surface code lives beside its routes in `_lib` or `_components`; `src/controllers`, `src/tools`, and `src/web` are retired extension roots.
- Host entries are generated from routes. Flat `src/exports` modules expose reusable capabilities rather than forwarding host entries.
- Services, models, schemas, dataTypes, types and constants respect their dependency boundaries. Runtime capabilities come from admitted services, not ambient host state or live global registries.
- `data-type-placement` (error) requires Effect data types (`Data.TaggedError`, `Schema.TaggedError`, `Schema.ErrorClass`, `Schema.TaggedErrorClass`, `Data.TaggedEnum`, `Data.Class`, `Data.TaggedClass`, `Data.Error`, `Brand`) and `Error` subclasses (including classes extending local error classes) to live under flat, browser-safe `src/dataTypes/` (runtime imports limited to `effect`, `src/constants`, `src/types`, `src/dataTypes`, and browser-safe package exports; `src/types/` cannot import `src/dataTypes/`). Every package has migrated, so the rule has no allowlist: any declaration outside `src/dataTypes/` is reported.
- `effect-error-class` (error) rejects classes whose `extends` heritage resolves to a builtin `Error` class and directs authors to `Data.TaggedError` (or `Schema.TaggedError` when a schema exists) with one props object. A local error family uses a `Data.Error` parent with a `_tag` union. Every package has migrated, so the rule has no exemption list.
- `effect-plugin-boundary` rejects `defineServiceTag`. Declare `defineServiceContract<Shape>()(id, { scope, description })` from `@agimon-ai/po-core/serverPlugin` with a nonblank description for Po Brain. Publish that same key from the contract file.
- `effect-plugin-boundary` rejects direct `Effect.forkDetach` calls in plugins. Use `Effect.forkScoped` inside the owning root or service layer so reload interrupts its work.
- `effect-plugin-boundary` flags direct self-rescheduling in `Promise.finally` and a busy flag set on reentry but only cleared inside deferred work. Reload can interrupt admission before that work starts, leaving the flag set. Consume pending demand synchronously before admission and reschedule only for fresh demand. This syntax check does not trace aliases or prove termination.
- Service contract ownership, provider replacement, cancellation, subscription cleanup, package metadata, API manifests, and web/native tool presentation satisfy their respective contracts.
- Package guidance under `src/prompts/<name>/SKILL.md` has valid frontmatter, matching names, `llms.txt` links, and published resources. Resource-kind checks prevent shipped guides becoming unconditional full-text prompt context.
- `codemode-namespace-when` rejects selection callbacks that register or dispose a namespace. Declare `when` instead. `codemode-namespace-access` requires explicit access on namespace literals and checks named relative factory imports. Both are preset errors.
- `effect-root-contracts` requires explicit boolean exclusivity and rejects discarded provider releases. `follow-lifetime` flags discarded follow handles and registering callbacks with no cleanup return. `shared-session-services` also checks direct service imports of session roots. The opt-in `no-module-mutable-state` warns at the repository root about mutable backend bindings.

<!-- po-assistant-terminology: ignore - names the word the rule rejects -->

- `po-assistant-terminology` (error) flags "bot" for Po sessions and agents in source string literals and JSX text, and, from each package's `package.json`, in `src/prompts/**/*.md`, `llms.txt`, `README.md`, the description and `locales/*.json` values ("机器人" in `zh-CN`). Keep a legacy id or external term with a `po-assistant-terminology: ignore - <reason>` comment on the same or previous line.

See [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for authoring guidance. The preset and individual rule declarations are the exact enforced contract.

## Public API

The default export is `poExtensionPlugin`. Named exports include `rules`, `recommended`, `migration`, and individual rule definitions.
