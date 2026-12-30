# Package APIs and host composition

A server plugin can mount an HTTP handler beside its owning host, workspace, or session scope. Po Web forwards requests; the headless host executes the handler in process.

For the routing table, a working routed example, and browser URL construction, use [Package APIs](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/package-apis.md). Standard extensions author `api/<base-path>/route.server.ts` under the appropriate `src/extensions` scope; `po-build` generates registration and manifest metadata.

## Handler lifetime

The low-level `PoApi` contract from `@agimon-ai/po-core/packageApi` contains:

- `basePath`: the segment below the scope's plural `plugins` mount.
- `start(context)`: creates one handler per mount.
- Handler `fetch(request)`: receives paths relative to that mount.
- Handler `close()`: releases owned resources, including after partial startup.

A request to `/api/workspaces/w/sessions/s/plugins/runner/runners/r1/log` reaches the `runner` handler as `/runners/r1/log`. The URL names the addressed workspace and session. Lookup starts at the addressed scope and falls back to the nearest ancestor that serves the API; a missing handler across all eligible scopes returns `404`. Conflicting base paths are diagnosed rather than silently replacing the first handler. An optional handler failure must not remove unrelated APIs.

Rebuild a changed server package. New sessions can import its new content-addressed build; a browser reconnect does not replace the code held by an existing session.

## Authority

`PoApiContext` supplies admitted scope, workspace/session identity, environment, and optional host capabilities. Its process credentials are not browser credentials and must not be returned to clients.

Use trusted caller stamps when locality, device identity, or step-up matters. Never accept browser-provided identity headers, repository paths, or IDs as authority. Each handler still validates methods, body shape, resource ownership, path containment, and response/stream limits.

The low-level `serveHeadlessServer` listener accepts an optional `token`; binding to loopback is not authentication.

Packages are trusted executable code. Scope is a lifecycle and routing boundary, not operating-system isolation.

## Compose a Node host

The public host primitives belong to **`@agimon-ai/po-core`** (and the Node platform to **`@agimon-ai/po-host-node`**), not an `@agimon-ai/po-cli/server` subpath:

```ts
import { serveHeadlessServer } from '@agimon-ai/po-cli/server';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { createNodePlatform } from '@agimon-ai/po-host-node';
```

A custom entry point supplies an explicit platform, admitted environment/home, session storage, package candidates, and model/runtime dependencies. It owns scope readiness and closes the listener, hub, manager, and their resources. Reuse those contracts rather than duplicating the distribution's composition or importing private CLI files.

The `po-server` executable provides that distribution composition. Its session storage uses SQLite directly; no separate Pi child, JSONL journal adapter, or private filesystem command transport is required.

See [Lifecycle](lifecycle.md), [Client protocol](ipc.md), [Contract export](api-export.md), and [Security](security.md).
