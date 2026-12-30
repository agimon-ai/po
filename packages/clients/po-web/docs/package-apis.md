# Package APIs

Package APIs run beside their owning server scope. Po Web forwards requests; it does not load handlers, select server packages, or grant filesystem authority.

## Routing model

| Scope     | Package prefix                                                             | WebSocket                                                 |
| --------- | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| Host      | `/api/plugins/<base-path>`                                                 | `/api/ws`                                                 |
| Workspace | `/api/workspaces/<workspace-id>/plugins/<base-path>`                       | `/api/workspaces/<workspace-id>/ws`                       |
| Session   | `/api/workspaces/<workspace-id>/sessions/<session-id>/plugins/<base-path>` | `/api/workspaces/<workspace-id>/sessions/<session-id>/ws` |

Scope comes from the path, not query parameters. A session must belong to the named workspace. Handler lookup starts at the addressed scope and falls back to the nearest ancestor that serves the API. If none serves it, the request returns `404`. Singular `/api/plugin` and flat session routes have no aliases. `global` is an identity-issuer tier, not a server scope.

Host and workspace settings live beside `plugins`, at `/api/settings` and `/api/workspaces/<workspace-id>/settings`.

## Declare an API

Standard extensions author an API route under `src/extensions`, for example:

```text
src/extensions/workspaces/sessions/(backend)/api/runner/route.server.ts
```

The folder names the base path; the route default-exports a `defineRoute` declaration from `@agimon-ai/po-core/pluginAbi`. `po-build` generates the server plugin entry and its `poServer` metadata. Do not maintain a second handwritten registration table. See the [Runner implementation](https://github.com/agimon-ai/po/blob/main/packages/default/po-runner/src/extensions/workspaces/sessions/%28backend%29/api/runner) and the [extension authoring guide](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions).

The lower-level API contract is exported from `@agimon-ai/po-core/packageApi`: a `PoApi` has a `basePath` and `start(context)`, which returns a Fetch-compatible `fetch(request)` handler and `close()`. Startup runs once per mount. Cleanup must release owned timers, watchers, streams, and child resources, including after partial startup.

The host strips the complete scope and package prefix. Replace `<run-id>` with an actual runner ID. For example:

```text
/api/workspaces/<workspace-id>/sessions/<session-id>/plugins/runner/runners/<run-id>/log
```

reaches the `runner` handler as `/runners/<run-id>/log`.

## Composition and changes

The headless host resolves configured packages and their built entries for each scope. Synchronization prepares installed packages and shared browser builds; it does not publish per-repository server generations. Rebuild a changed package and run `po sync` when its installation or browser output needs updating. New sessions use the selected built entries; an existing session does not acquire new server code merely because its browser reconnects.

See [Web bundling](bundle.md) and [contract export](https://github.com/agimon-ai/po/blob/main/packages/cli/po-cli/docs/server/api-export.md).

## Caller authority

`PoApiContext` supplies the owning scope, admitted workspace/session identity, and host-provided capabilities. Its environment and process credentials are trusted server context, never browser authority. Do not return them to clients.

The listener authenticates requests and strips caller-supplied identity stamps before dispatch. Use the trusted caller contract when an operation requires locality, device identity, or step-up. Handlers still validate methods, bodies, identifiers, paths, and authorization for their own resources. Bound reads, streams, logs, and response sizes.

Browser session paths use `sessionApiPath` from `@agimon-ai/po-core/web`. The host binds its authoritative session-to-workspace lookup; unknown ownership fails instead of guessing a mount. Use the shared sealed transport for remote HTTP, not a private `fetch` bypass.

Package APIs are trusted executable code, not sandboxes. See [Remote security](security.md).
