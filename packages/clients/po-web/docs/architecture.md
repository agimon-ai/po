# Architecture

Po Web serves browser assets and proxies authenticated HTTP and WebSocket traffic. Agent execution, session storage, server plugins, and remote-access policy belong to `po-server`.

```text
browser -> Po Web presentation proxy -> po-server -> session runtime
```

## Process ownership

`po-web` normally starts and supervises its own headless child. Passing `--headless-url` or `--headless-token` instead attaches to an externally managed server. Stopping a browser tab does not stop either process; stopping a presentation process also stops the child it owns.

The presentation process forwards its upstream credential without putting it in browser assets. It registers its origin with the headless remote runtime. The headless runtime owns the tunnel listener, pairing, device sessions, passkeys, sealed traffic, and server authorization. Presentation proxy checks do not replace those controls.

Browser plugins come from `poWeb.client`; server contributions come from `poServer`; explicit MCP contributions come from `poMcp`. No web-owned server loader or `poWeb.hub` exists. Browser code must not import backend routes.

## Dashboard ownership

The browser host owns authentication, verified composition loading, transport/session lifetimes, routing, and emergency recovery. A template supplies a complete application through `{ id, label, description, contractVersion: 3, app }`, not layout fragments. The host tries the configured compatible template, then Elegant, then the first available template by ID. Templates can replace conversation pages, settings, controls, rails, and normal dialogs, not merely colors.

`@agimon-ai/po-web-dashboard` provides shared stores, subscriptions, actions, and in-memory drafts. Its `/views` export is optional UI. Templates may reuse or replace those views, but they must not reset stores, reconnect transports, resend admitted requests, or clear unacknowledged drafts during replacement. Draft keys identify sessions, workspaces, or forms rather than templates. One-time credentials remain memory-only and clear on an actual target change.

React, the dashboard, router, and security runtime are shared through the host runtime facade. Composition bundles externalize them; installed templates import public package exports, not client implementation paths. Import `@agimon-ai/po-web-dashboard/styles.css` when reusing optional views.

## Composition and transport

The shared browser build contains selected client entries. Each host, workspace, or session mount publishes only its own composition. The headless host imports built server entries separately; server modules never enter the browser bundle.

Po Web serves non-API paths from its asset directory and forwards `/api/*` requests and scoped protocol WebSockets. It does not interpret session frames, own their saved history, or authorize package operations.

See [Web bundling](bundle.md), [Package APIs](package-apis.md), and the [multi-host bridge boundary](multi-host-bridge.md).
