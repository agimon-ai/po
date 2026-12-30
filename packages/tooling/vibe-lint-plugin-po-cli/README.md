# @agimon-ai/vibe-lint-plugin-po-cli

Deterministic Vibe-Lint rules for Po CLI packages. Requires Node.js 24 or newer and the `@agimon-ai/vibe-lint` peer version declared in [package.json](package.json).

## Configure

Use `po-cli/recommended` in Po’s `po-lint.config.yaml`. The plugin declares `@agimon-ai/vibe-lint` peer `0.0.1-alpha.60`; the Po workspace pins `0.0.1-alpha.62`.
For `vibe-lint.config.yaml` and the standalone command, see the [shared Vibe-Lint setup](https://github.com/agimon-ai/po/blob/main/CONTRIBUTING.md#vibe-lint-plugins).

## Rules

| Rule                  | Recommended | What it checks                                                                                                                                                                                                                                                                                                                                       |
| --------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `po-cli-architecture` | `error`     | Restricts `src/` to approved CLI folders (`bin`, `cli`, `composition`, `builders`, `dataTypes`, `extensions`, `exports`, `prompts`), prevents `src/builders` and `src/composition` from importing `src/cli`, rejects removed packages (`po-extension-contracts`, `po-web-contracts`, `po-kernel`), and forbids deep `/src/` imports across packages. |

## Public API

- Default export: `VibeLintPlugin` named `'po-cli'` with `rules`, `patterns.ownership`, and `configs.recommended`.
- `architecture`: the `po-cli-architecture` `RuleDefinition`.

## License

FSL-1.1-MIT
