# @agimon-ai/vibe-lint-plugin-po-core

Deterministic Vibe-Lint rules for Po core packages. Requires Node.js 24 or newer and the `@agimon-ai/vibe-lint` peer version declared in [package.json](package.json).

## Configure

Use `po-core/recommended` in Po’s `po-lint.config.yaml`. The plugin declares `@agimon-ai/vibe-lint` peer `0.0.1-alpha.60`; the Po workspace pins `0.0.1-alpha.62`.
For `vibe-lint.config.yaml` and the standalone command, see the [shared Vibe-Lint setup](https://github.com/agimon-ai/po/blob/main/CONTRIBUTING.md#vibe-lint-plugins).

## Rules

| Rule                       | Recommended | What it checks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| -------------------------- | ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `po-core-architecture`     | `error`     | Restricts `src/` to approved core folders (`systems`, `services`, `types`, `dataTypes`, `schemas`, `models`, `constants`, `extensions`, `pi`, `server`, `web`, `testing`, `exports`), prevents downstream `@agimon-ai/po-cli*` dependencies outside `@agimon-ai/po-core`, `@agimon-ai/po-logsink`, `@agimon-ai/po-theme`, and `@agimon-ai/po-web-security`, rejects removed packages and deep `/src/` imports, and enforces IoC boundaries for `@agimon-ai/po-agent` and `@agimon-ai/po-persist` host imports, and refuses the removed upstream `pi-durable` runtime. |
| `po-core-durable-features` | `error`     | Requires `pi-durable` definition helpers (`defineDoc`, `defineDocFamily`, `defineEntry`, `defineTask`, `defineExtension`, `defineTool`, `hook`, `section`, `wrapTool`, `wrapSection`) to live in `src/services/durable<Feature>/` (`docs.ts`, `entries.ts`, `tasks.ts`, or `extension.ts`) with lowercase `po.<feature>[.<name>]` kind names. In `layers/*` packages, `definePluginDoc` and `definePluginDocFamily` may sit anywhere in `src/` with `<pkg>.<name>` kinds.                                                                                             |

## Public API

- `plugin` (also the default export): `VibeLintPlugin` named `'po-core'` with `rules`, `patterns` (`ownership`, `durable-features`), and `configs.recommended`.
- `architecture`: the `po-core-architecture` `RuleDefinition`.
- `durableFeatures`: the `po-core-durable-features` `RuleDefinition`.

## License

FSL-1.1-MIT
