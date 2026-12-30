# @agimon-ai/po-pi-extension

Node-only discovery, preloading, and hosting for configured Pi provider extension packages.

## Usage

The Po CLI enables this package automatically through its server extension entry. Standalone Node hosts can inject `createPiExtensionSupport(createNodePlatform().path!)` when creating model dependencies.

## Exports and services

- `@agimon-ai/po-pi-extension`: exports `createPiExtensionSupport`.
- `@agimon-ai/po-pi-extension/extensions/server`: Po server extension entry providing `po/pi-extension-support` at host scope (injects `po/async-context`, `po/host-crypto`, and `po/host-network`).

## Runtime boundary

Node-only. Edge and browser runtimes do not load this package.

## Development

```bash
pnpm --filter @agimon-ai/po-pi-extension build
pnpm --filter @agimon-ai/po-pi-extension test
pnpm --filter @agimon-ai/po-pi-extension typecheck
pnpm --filter @agimon-ai/po-pi-extension lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
