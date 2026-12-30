# Po

Po is a configurable agent runtime with a web console. This package installs everything you need to run it.

Po is alpha software. Keep backups before upgrades and expect configuration changes between releases. You need macOS or Linux and Node.js 24 or newer.

```bash
npm install -g @agimon-ai/po
po
```

Before launching, use `po --help` to explore commands and `po version --json` to inspect installed versions. For command-specific help, try `po sync --help`.

See [Getting started](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) for the first run.

## What it installs

| Package                                                                | Provides                                       |
| ---------------------------------------------------------------------- | ---------------------------------------------- |
| [`@agimon-ai/po-cli`](https://www.npmjs.com/package/@agimon-ai/po-cli) | The `po` commands and the headless `po-server` |
| [`@agimon-ai/po-web`](https://www.npmjs.com/package/@agimon-ai/po-web) | The web console that `po` opens                |

To run only the server, for example in a container, install `@agimon-ai/po-cli` on its own.
