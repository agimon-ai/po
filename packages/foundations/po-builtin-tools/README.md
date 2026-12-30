# @agimon-ai/po-builtin-tools

Builtin file tools (`find`, `ls`, `write`) for Po, with web, native, and MCP App renderers.

The [Po distribution](https://www.npmjs.com/package/@agimon-ai/po) loads this package as fixed core.

> **Alpha:** tool contracts may change between releases.

## Requirements

- Node.js 24 or newer

## Install

Po loads this package automatically before layer contributions. Do not add it to a layer in `.po/presets.yaml`.

## Builtin tools

The session extension registers three file tools on server, web, native, and Session MCP with MCP App widgets:

- `find`: searches files by glob pattern relative to a directory, respecting `.gitignore`.
- `ls`: lists directory entries sorted alphabetically, including dotfiles.
- `write`: writes file contents, creating parent directories automatically.

`grep`, `read`, and `edit` live in `@agimon-ai/po-grep`, `@agimon-ai/po-read`, and `@agimon-ai/po-edit`. The `/tools` command lives in `@agimon-ai/po-ui`.

## Public API

- `@agimon-ai/po-builtin-tools/extensions/server`, `./extensions/web`, `./extensions/native`: host, web, and native extension entry points.
- `@agimon-ai/po-builtin-tools/apiContracts`: the server API contract (tools only, no HTTP or socket surface).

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
