# Web plugins

A web plugin adds browser behavior for a selected Po package. Host-side APIs, credentials, filesystem access, and process control stay in its server contribution.

## Authoring

Standard extensions put browser declarations under `src/extensions/**/(frontend)`. Each routed `.web.ts` or `.web.tsx` file default-exports one typed `define*` declaration. Place private implementation in neighboring `_lib` or `_components` folders. A `.native` sibling is a separate interface contribution, not browser code.

`po-build` generates the client entry, `poWeb` metadata, and `./extensions/web` export. The client entry exports a `webPlugin` definition. Its manifest identifies the plugin and its built client; do not maintain a parallel handwritten inventory of routed contributions.

Use the [extension guide](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions) for layout and [Po Build](https://github.com/agimon-ai/po/blob/main/packages/core/po-build) for generation. Server behavior uses `poServer`, never a `poWeb.hub` entry.

## Shared state and transport

Plugins can contribute controls, renderers, settings, slots/fills, channels, and complete template applications. Use the host's navigation and session actions rather than opening private transports or selecting another plugin by implementation import.

Use `defineHostStore` for page state and `defineSessionStore` for session-keyed records. Validate channel payloads before applying them, including after reconnect. A missing slot or broken optional renderer should produce a diagnostic or fallback, not take down the application.

The browser composition shares React, stores, CodeMirror, components, contracts, and the security runtime with the host. Import browser-safe public contracts and your own frontend modules; do not import Node built-ins, backend routes, server frameworks, or another plugin's private implementation.

Remote HTTP uses `browserTransport.fetch` from `@agimon-ai/po-web-security/browser`, or `browserTransportForHost(hostId).fetch` for an explicitly targeted host. Direct `fetch` bypasses payload sealing. This is a trusted-code obligation, not something the host can enforce inside arbitrary plugin JavaScript.

## Build and changes

Build the extension, then run `po sync` when its installation or shared browser output needs refreshing. Vite can hot reload browser source during development. Server changes require a rebuilt server entry and an appropriate server lifecycle change; a page refresh alone does not reload an existing session's server modules.

See [Architecture](architecture.md) for whole-application template ownership, [Package APIs](package-apis.md) for server calls, and [Remote security](security.md) for trust limits.
