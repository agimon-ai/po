# Multi-host Po Home bridge

Po Home connects to its local hub, paired remote hosts, and Po Cloud through a same-origin host proxy and per-host browser runtimes.

## Server proxy and host table

`src/adapters/httpServer.ts` maintains a process-local host table mapping safe host keys (1 to 80 ASCII letters, digits, underscores, or hyphens) to `{ origin, label }`. Entries are not persisted across server restarts, and no credentials are stored in the table.

- **Host management API:** Local-only `/api/hosts` (`GET` returns `{ hosts }`, `POST` accepts `{ hostKey, origin, label }` and rejects duplicate keys with `409`) and `/api/hosts/:hostKey` (`DELETE` returns `{ removed }` and closes only that host's proxied WebSockets). Every request requires the exact presentation `Host` header and a loopback socket; mutations require an explicit exact `Origin`, while `GET` allows an absent `Origin` and rejects foreign origins. Only HTTPS named hosts and HTTP loopback development hosts are allowed; quick tunnels are refused.
- **Path forwarding (`/hosts/:hostKey/*`):** Requests and WebSocket upgrades resolve against the host table before forwarding, strip only the `/hosts/:hostKey` prefix, preserve query parameters, and return `404` for unknown keys. Cross-origin upstream redirects return `502`, while same-origin redirect `Location` headers are rewritten with the `/hosts/:hostKey` prefix. Prefixed session MCP management and frontend registration routes are refused.
- **Device cookie isolation:** Upstream `__Host-po_device` cookies are translated to `po_device_<hostKey>_<first 16 hex chars of SHA-256(origin)>` with `Path=/; HttpOnly; SameSite=Strict`, plus `Secure` on an encrypted socket. The proxy retains `Expires` or `Max-Age` when supplied and does not set `Domain`. Outbound requests translate only the matching host cookie back to `__Host-po_device` and strip other hosts' cookies.

## Browser runtimes

`src/web/app/sessionRuntime.ts` coordinates three runtime layers so host state, sockets, and transports remain isolated by `hostId`:

- **`protocolRuntime.ts` (`startProtocolRuntime`):** Accepts an optional `HostProtocolRuntime` (`hostId`, `openLink`, `restore`, `onSignInRequired`). For secondary hosts, it qualifies presentation session IDs with `qualifyHostId`, localizes wire IDs with `localHostId`, restores host-scoped sealed channels, and marks protocol mismatches via `markUpdateRequired(host.hostId)` without reloading Po Home or disrupting other hosts.
- **`pairedHostRuntime.ts` (`startPairedHostRuntime`):** Watches paired host changes and restores stored host grants from `sessionStorage` against `/api/hosts`. Each paired host owns its own protocol runtime over `/hosts/<hostKey>/api/ws`, `createProtocolHubSocket` listener, host-scoped `bindHostTransport` and `bindBrowserTransport` bindings, workspace host label, and 15-second session/workspace refresh loop. Removing a paired host disposes only its socket, timers, transport bindings, and host-qualified store entries. Remote plugin UI loads fail-closed: the runtime reads the host's verified package list from `/api/hosts` and resolves only this Po Home instance's already-signed copies via `readRemoteWebCompositions`.
- **`cloudRuntime.ts`:** Connects Po Cloud through `/hosts/cloud` (`CLOUD_PROXY_PREFIX`) using `passThroughTransport` over the loopback proxy (which forwards over TLS to Po Cloud). `bindCloudBrowserTransport` binds HTTP requests for `CLOUD_HOST_ID`, `watchCloudHostEvents` subscribes to `/hosts/cloud/api/ws` for list updates, `cloudHostRuntime` creates per-session protocol runtimes targeting `/hosts/cloud/api/workspaces/<workspace>/sessions/<session>/ws`, `watchCloudSessionChannels` binds focused cloud session channels and child threads, and `readCloudPluginIds` reads plugin IDs from `/hosts/cloud/plugins/compositions.json` so Po Home loads its own signed plugin copies.

For Cloud HTTP requests, the proxy returns `403` without the Desktop launch key and `401` when the Cloud credential is missing (not signed in).

## Remote plugin verification boundary

Remote web compositions never execute untrusted URLs served by a remote host. Paired hosts and Po Cloud provide only plugin identifiers; Po Home mounts its own locally verified plugin bundles for matching IDs. Full per-host remote signer pinning in the service worker requires a persisted `{ hostId, configuredOrigin, signerPublicKey, trustEpoch }` record backed by explicit pairing and fingerprint confirmation, and remains fail-closed until implemented.

## Verification

- `tests/integration/multiHostProxy.test.ts` covers multi-upstream forwarding, path and query preservation, unknown-host HTTP and upgrade `404` responses, cookie isolation, redirect origin guards, local-origin enforcement, quick-tunnel refusal, and isolated host removal.
- `tests/integration/httpServer.test.ts` covers unprefixed single-host behavior.
