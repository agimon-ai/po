# @agimon-ai/vibe-lint-plugin-po-web

Deterministic Vibe-Lint rules and design-pattern context for Po web packages and shared web component libraries. Requires Node.js 24 or newer and the `@agimon-ai/vibe-lint` peer version declared in [package.json](package.json).

## Configure

Use `po-web/recommended` in Po’s `po-lint.config.yaml`. The plugin declares `@agimon-ai/vibe-lint` peer `0.0.1-alpha.60`; the Po workspace pins `0.0.1-alpha.62`.
For `vibe-lint.config.yaml` and the standalone command, see the [shared Vibe-Lint setup](https://github.com/agimon-ai/po/blob/main/CONTRIBUTING.md#vibe-lint-plugins).

## Rules

All 9 rules run at preflight. In `po-web/recommended`, the i18n rules default to `warn` and the other 7 rules default to `error`.

| Rule                           | Recommended | What it checks                                                                                                                                              |
| ------------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `po-components-layer-boundary` | `error`     | Enforces inward layer imports in shared component libraries and forbids `src/components` from importing `src/theme`.                                        |
| `po-web-layer-boundary`        | `error`     | Enforces client and server layer order in web packages and keeps browser code separate from server code outside `src/types`.                                |
| `no-arbitrary-style-value`     | `error`     | Disallows arbitrary Tailwind values for typography, border radius, tracking, and line height outside theme tokens (allows `rounded-[inherit]`).             |
| `no-cross-feature-import`      | `error`     | Prevents modules under `src/web/features/<feature>` from importing sibling features.                                                                        |
| `no-raw-theme-color`           | `error`     | Disallows literal hex, RGB, and HSL colors in browser and native UI code in favor of theme tokens.                                                          |
| `no-untranslated-jsx`          | `warn`      | Flags untranslated JSX text, UI copy props, and activity group headings in production client files.                                                         |
| `no-untranslated-surface-copy` | `warn`      | Flags untranslated MCP tool widget titles/fields and person-facing client notifications.                                                                    |
| `prefer-shared-primitive`      | `error`     | Requires shared primitives from `@agimon-ai/po-web-components` instead of raw `<button>`, `<input>`, `<textarea>`, `<select>`, or `role="option"` elements. |
| `web-file-naming`              | `error`     | Enforces `PascalCase` components, `use*` hooks, and `<topic>Store.ts` stores under `src/web/` (excluding TanStack Router `src/web/routes`).                 |

## Patterns

`patterns` provides directory-level design-pattern context surfaced by Vibe-Lint before editing web packages (`po-web-*`) and component libraries (`po-components-*`), covering shared types, server layers, browser layers, theme/token modules, tests, and package metadata.

## Public API

- `poWebPlugin` (also the default export): `VibeLintPlugin` named `'po-web'` containing `rules`, `patterns`, and `configs.recommended`.
- `recommended`: `PluginConfigPreset` mapping all 9 rules to their default severities.
- `patterns`: record of `PatternDefinition` entries for web and component-library directories.
- `rules` and individual rule exports: `poComponentsLayerBoundary`, `poWebLayerBoundary`, `noArbitraryStyleValue`, `noCrossFeatureImport`, `noRawThemeColor`, `noUntranslatedJsx`, `noUntranslatedSurfaceCopy`, `preferSharedPrimitive`, and `webFileNaming`.
- `isComponentLibrary(configRoot: string): boolean`: returns `true` when `configRoot` has `src/components` and no `src/web`, distinguishing shared component libraries from full web packages.

## License

FSL-1.1-MIT
