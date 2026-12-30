# Server security

The direct listener is a powerful control surface. Its token can authorize prompts, model/configuration changes, extension responses, and mounted package calls. Treat it as session-control authority, not a read-only API key.

## Direct-client credentials

Keep the default loopback bind. A non-loopback bind requires a contained server and does not replace authentication. Create the attach token outside the repository in an owner-only location and pass its path through `--auth-token-file`. The server reads the file; it does not create or protect it. Do not place a raw token in the server's argument list, a public environment file, or a shared log.

Normal control HTTP and WebSocket calls require the token. Prefer `Authorization: Bearer <token>` or `x-po-token` over URL query credentials. `/api/health` is deliberately public. Explicit bootstrap, OAuth/MCP, and package-issued authentication routes have their own restricted admission; they are not unauthenticated control aliases.

A bearer capability is not per-operation authorization. Protect its holders and any proxy that supplies it. Rotate it by stopping the server, replacing the private file, and restarting. Inspect current state before retrying a mutation after disconnection.

## Trusted package code

The host selects built `poServer` entries from configured packages and checks that entries remain inside their package. Mutable packages use content-addressed snapshots. These checks establish selected code identity and lifecycle, not whether the package is benign.

For a manual read-only deployment, set `PO_IMMUTABLE_INSTALL=1` in the service environment only if the installed Po payload cannot change while the server is running. This is not a CLI flag. The server imports the payload in place and still snapshots mutable packages outside it. Install each upgrade in a new directory and restart the server to switch releases. See the [VPS pin warning](https://github.com/agimon-ai/po/blob/main/docs/self-hosting.md#quickstart-with-po-deploy) before relying on immutable installs.

Required selected-package failures block their affected scope. Optional failures are reported; no failure authorizes a different module directory or another workspace. Synchronization prepares installations/artifacts separately from request dispatch.

Handlers receive host-provided scope and capabilities. They must independently validate inputs, resource ownership, file paths, and limits on bodies, reads, streams, and outputs. Listener authentication never justifies returning environment values or process credentials. Caller identity must come from verified stamps, not browser-supplied headers.

## Browser and remote access

Po Web serves assets and forwards its upstream credential without embedding it in browser code. The headless remote runtime owns the separate tunnel listener, pairing, device sessions, passkeys, sealed transport, and signed publication. Do not expose a raw listener through an unauthenticated TCP forwarder.

A paired browser, session MCP connector, and direct-token client use different credentials and admission rules. A connector token does not grant administrative access. Revocation blocks future admissions but cannot undo work already completed.

Read the [web remote-security guide](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/security.md) before sharing access. A tunnel changes reachability, not execution privileges.

## Execution and stored data

Unsandboxed sessions run with their admitted environment and the server account's operating-system privileges. Optional workspace sandbox providers add an explicit execution boundary when installed, available, and selected; pairing alone does not enable one. Trust the actual sandbox state and mounts, not a picker or path prefix. Plan mode is not OS isolation.

Neither loopback checks nor file permissions defend against root, a compromised owner account, or hostile same-user code. Writable mounts, credentials inside the boundary, network access, and the container engine retain their stated authority.

Session history persists in the SQLite store with explicit ownership. Keep the Po home and stores private; do not open a second writer to bypass an ownership error. Live output and bounded presentation windows are in-memory reconnect aids, not a persistent audit log. Deleting a session does not delete arbitrary files written into its workspace.

Telemetry and command logs may contain caller- or package-supplied values. Coarse built-in metrics do not prove every extension, model provider, handler, or downstream service avoids logging content. Review those destinations separately.

See [Client protocol](ipc.md), [Lifecycle](lifecycle.md), and [Po security](https://github.com/agimon-ai/po/blob/main/docs/security.md).
