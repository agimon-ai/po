# @agimon-ai/po-remote

Remote access gateway for a Po host: the tunnel, pairing, device trust, passkey step-up, the dev proxy and host federation.

## Requirements and composition

Requires Node.js 24 or newer. Po ships this package as a fixed foundation on Node: the CLI composes it, so it is never selected in `.po/presets.yaml`. Cloud does not load it.

## Entries

- `@agimon-ai/po-remote`: `createRemoteRuntime`, which the CLI starts once per host and binds as po-core's `po/remote-gateway`; `createRemoteApi`, the `/api/remote` package API; `relayDevProxySocket` for the web server's dev proxy; and `createDefaultHubFederation`.
- `@agimon-ai/po-remote/extensions/web`: the Remote control settings page and its summary line, the rail status spot each template marks (`rail-status`), and the remote access and pairing approval dialogs. The phone's Remote control screen stays in po-native: device trust is app-owned, and a plugin's native transport refuses `/api/remote`.

po-core never imports this package. The contracts it implements live in `@agimon-ai/po-remote/remoteContract` (route names, settings and device types, own-device route classification), `@agimon-ai/po-core/remoteOrigin` and `@agimon-ai/po-core/sessionMcpContract` (which Session MCP routes are public, host-only or phone-reachable). Federation grant storage lives in `@agimon-ai/po-federation`, which Cloud also loads.

## Independent connections

`RemoteConnectionsDialog` manages the tunnel and relay states separately. The relay card links the host through Po Cloud and only mints pairing codes after relay admission. The tunnel card never starts, stops, or pairs the relay, and its use is optional.

Local connection controls are `/api/remote/{relay,tunnel}/{state,enable,disable,codes}` plus transport-specific pairing approval and session revocation. They require the local presentation origin and CSRF header. The existing local `/api/remote/disable` stops both listeners. Legacy environment-configured relay and LAN modes retain their one-listener behavior.

Each listener owns its pairing codes, sessions, channels, timers, and failures. Native can explicitly scan the other connection's QR for a host whose signer it already trusts. The host verifies a fresh origin-bound proof with the existing trusted device key, and issues a new session on the chosen connection. No cookies move across. A refused switch does not try another route. Revoking the trusted key ends its sessions on both routes.

## Tailscale Serve

Choose Tailscale on the tunnel card and enter the exact `device.tailnet.ts.net` name (Detect reads it from `tailscale status --json` through the host-only `/api/remote/tunnel/tailscale` route), or set `PO_TAILSCALE_SERVE_HOSTNAME` in the host service environment, which wins over the setting. When the operator turns on the tunnel connection, Po uses the existing origin-pinned paired gateway on `127.0.0.1:7543` instead of starting a Cloudflare connector, then checks through the HTTPS name that the pairing page answers and `/api/health` refuses. If either check fails, the connection stays off and the notice shows the `tailscale serve --bg --https=443 http://127.0.0.1:7543` command. After a restart, Po does not restore the `PO_TAILSCALE_SERVE_HOSTNAME` override connection automatically. A saved Tailscale setting can restore if the enabled tunnel intent is still valid. Check the connection after restarting and re-enable it locally if needed. The normal loopback presentation and headless listeners are unchanged. The operator manages the Serve proxy, certificates and tailnet grants separately; Po never runs `tailscale serve`, does not enable Funnel, and does not treat forwarded identity headers as device authorization. See the [VPS setup guide](https://github.com/agimon-ai/po/blob/main/templates/po-selfhost-vps/README.md#optional-private-https-with-tailscale-serve).

## Help

The package registers `help-how-to-remote` in Help mode through `src/prompts/help-how-to-remote/SKILL.md`.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
