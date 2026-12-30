# @agimon-ai/po-ui

The `/tools` inventory command and shared UI contracts for Po. The builtin file tools (`find`, `ls`, `write`) live in `@agimon-ai/po-builtin-tools`.

The [Po distribution](https://www.npmjs.com/package/@agimon-ai/po) loads this package as fixed core. Extension authors can depend on its public subpaths without adopting the full distribution.

> **Alpha:** UI and contribution contracts may change between releases.

## Requirements

- Node.js 24 or newer

## Install

Po loads this package automatically before layer contributions. Do not add it to a layer in `.po/presets.yaml`.

## Commands

The session extension registers one inventory command:

- `/tools`: lists tool calls recorded in the session transcript, not currently available tools.

To inspect the resolved harness without MCP configuration, run `po --explain --no-mcp`.

## Public API

- `@agimon-ai/po-ui`: re-exports core config/footer/leader types, `PoUiState`, `createUiTelemetry`, `DEFAULT_THEME` / `DEFAULT_THEME_NAME` / `writeDefaultThemeFile`, and `parsePoHarnessMetadata`.
- `@agimon-ai/po-ui/config`, `./footer`, `./leader`, `./leaderRegistry`: config, footer, and leader-key contribution contracts and registry helpers.
- `@agimon-ai/po-ui/theme` and `./themes/po-dark.json`: theme defaults and bundled `po-dark` theme definition.
- `@agimon-ai/po-ui/skills`, `./uiState`: skill metadata and UI state models.
- `@agimon-ai/po-ui/harnessMetadata`, `./logSinkTelemetry`: harness metadata readers and UI telemetry helpers.
- `@agimon-ai/po-ui/extensions/server`: host extension entry point.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Maintained by [Agimon](https://agimon.ai/about).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
