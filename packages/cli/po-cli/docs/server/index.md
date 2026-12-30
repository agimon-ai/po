# Headless server

`po-server` is Po's headless execution process. It owns session runtimes, scoped server plugins, persistent SQLite storage, and authenticated HTTP/WebSocket services. Browser and native clients display that work without running their own agent engine.

The executable ships with `@agimon-ai/po-cli` and requires Node.js 24 or newer. Do not add the distribution host to `presets.yaml` as an extension.

Start with [Getting started](getting-started.md). `--no-session` skips creating the launch session; it does not prevent saved assistants from reopening. A host can own multiple workspaces and sessions in one process.

## Guides

- [Getting started](getting-started.md): private token file, launch options, and browser attachment.
- [Lifecycle](lifecycle.md): scope readiness, storage ownership, reloads, and shutdown.
- [Client protocol](ipc.md): scoped HTTP/WebSocket routes and state recovery.
- [Package APIs](api.md): handler registration, authority, and public Node entry points.
- [Contract export](api-export.md): compiled OpenAPI/AsyncAPI and coverage gaps.
- [Security](security.md): direct-client credentials, remote access, and execution boundaries.

The direct listener is not a public gateway or an execution sandbox. Read the security guide before exposing it.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](../../LICENSE).
