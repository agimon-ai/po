# @agimon-ai/po-mode

Mode ownership, catalog lifecycle, commands, projections, and reload state for Po sessions.

Requires Node.js 24 or newer. Po loads this package as a fixed foundation; it is not selected in `.po/presets.yaml`.

## Exports

- `@agimon-ai/po-mode`: root exports combining mode schemas, `defineMode`, `registerModeOwner`, `serverModes`, `createModeCatalogClient`, `headlessModeCommand`, and validation helpers.
- `@agimon-ai/po-mode/catalog`: session mode catalog implementation and lifecycle management.
- `@agimon-ai/po-mode/command`: `/mode` command parsing and dispatch handlers.
- `@agimon-ai/po-mode/mode`: mode TypeBox schemas, constants (`PO_MODE_CATALOG_SERVICE`, `MODE_TOOL_NAME`, `PO_MODE_ENTRY_TYPE`), and the session catalog contract `PO_MODE_CATALOG_CONTRACT` (`yield* PO_MODE_CATALOG_CONTRACT` or `scope.resolve(PO_MODE_CATALOG_CONTRACT)`).
- `@agimon-ai/po-mode/modeDefinition`: `defineMode` and typed mode definition contracts (`DefinedMode`, `ModeDefinition`, `ModeExecution`, `ModeOwner`).
- `@agimon-ai/po-mode/owner`: `registerModeOwner` for registering mode owners with a session catalog.
- `@agimon-ai/po-mode/projection`: session mode state projection helpers for client surfaces.
- `@agimon-ai/po-mode/reloadHandoff`: reload handoff helpers for preserving mode state across session reloads.
- `@agimon-ai/po-mode/extensions/server`: generated server extension entry installing mode services through Po core.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## Verify

Run `pnpm test` from this package. Expect the mode factory tests to publish state after an
action and reject an aborted action before running feature behavior.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
