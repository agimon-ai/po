# @agimon-ai/po-web

Browser presentation host for Po sessions.

Po Web is a presentation-only process. It serves the browser shell and PWA, bundles browser plugins, and proxies `/api` HTTP and WebSocket traffic to the client-neutral `po-server`. Session state, native Team children, APIs, channels, authorization, history, and replay stay in the headless process.

## Install

This is the web-only launch path. You need macOS or Linux and Node.js 24 or newer. Follow [Install and launch](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) for both packages, configuration, and provider setup.

```bash
po-web
```

Use `po-web --help` for launch options or `po-web --version` to check the installed client. Neither starts a server.

Open the URL Po Web prints. If the UI port is busy, choose a free one with `--port`, for example `po-web --port 7535`. The presentation process starts a headless `po-server` on `127.0.0.1:7534`, forwards a generated credential to it, and stops it on exit.

Pass `--headless-url` or `--headless-token` to attach to an externally managed headless process; Po Web then starts nothing. If the default backend port is occupied, it starts its own authenticated child on an available port. The credential is forwarded by the proxy and never embedded in browser assets. A manually supplied token flag is visible in the presentation process's arguments. If attachment fails, check the upstream URL and use the same private token file as `po-server`. See [the attach recipe](docs/getting-started.md#attach-to-an-existing-server).

## Extension surfaces

Packages contribute browser UI through `poWeb.client`. Server channels and APIs are declared through `poServer` and loaded only by the headless process. Po Web does not load a server half of a browser plugin.

## Guides

| Guide                                          | What it covers                                      |
| ---------------------------------------------- | --------------------------------------------------- |
| [Getting started](docs/getting-started.md)     | Startup, proxy options, and browser development     |
| [Architecture](docs/architecture.md)           | Browser, presentation proxy, and headless ownership |
| [Web plugins](docs/plugins.md)                 | Browser plugin declarations and UI contributions    |
| [Package APIs](docs/package-apis.md)           | Headless API scopes and caller context              |
| [Web bundling and serving](docs/bundle.md)     | Browser build outputs and serving                   |
| [Remote security](docs/security.md)            | Browser transport and deployment boundaries         |
| [Multi-host bridge](docs/multi-host-bridge.md) | Host proxy and per-host browser runtimes            |
| [Session MCP](docs/session-mcp.md)             | Exposing a live session to a custom MCP connector   |

## Programmatic use

```ts
import { serveWeb } from '@agimon-ai/po-web';
```

## Named checkout environments

Run `po sync --environment test`, then `po-web --environment test` from a Po checkout.
One of `dev`, `test` or `staging` selects `<checkout>/.po/<name>` for configuration, agent
state and build records. Build the local packages first: missing builds fail
instead of falling back to the stable install.

Set `web.port` and `web.headlessPort` in that home's `config.yaml` to run environments
side by side. Explicit port flags override configuration; absent configuration uses
dev `7633`/`7634`, test `7733`/`7734` or staging `7833`/`7834`. Occupied
named-environment ports fail rather than falling back. Plain launches retain `7533`/`7534`.
The staging name selects local state, not a hosted deployment. Ports are read at launch and do not change during reload.
Package-source watching defaults off for checkout environments; `server.watchPackages`
enables it. Explicit package reload and selection refresh remain available. Rebuild
the owning package before reloading it. Shared-scope reload still requires consent.

The checkout shares minimal dev/staging config baselines. A fresh checkout does not need the gitignored `.po/test/config.yaml`. To set test ports explicitly, use:

```yaml
web:
  port: 7733
  headlessPort: 7734
```

Do not replace an existing configuration just to add these settings.

### Global account settings

The Global YAML editor reads the signed-in membership's account document. Save is enabled only for a changed draft on the issuer's own origin. Discard restores the last saved text. Reload confirms before replacing an unsaved draft. Conflicts keep the draft and require a reload. Each save sends the document hash and opaque membership ID, so a changed sign-in cannot write another membership's document. Desktop remains read-only.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).

Resolve @agimon-ai/po-web/bin/serve for the executable presentation server. The package root remains the library entry.
