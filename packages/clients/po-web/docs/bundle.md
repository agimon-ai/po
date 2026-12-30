# Web bundling and serving

Po Web serves browser code. `po sync` prepares shared browser builds; the headless server imports built server plugins separately.

```text
configured package roots
  +-- poWeb.client -> shared browser build -> verified browser composition
  +-- poServer     -> built entry import   -> headless server scope
```

## Build output

The browser shell ships with `@agimon-ai/po-web`. The shared plugin build lives below `<Po home>/build/web/<key>/` (`~/.po` by default; named checkout environments have separate homes), with build metadata, plugin slot entries, chunks, assets, and the selected package roots. The key includes host and client-entry content, so changed inputs produce a new build. Publication renames a complete staged directory into place.

Each scope publishes its own ordered `[slot, entry]` pairs and stylesheets from that shared build. The browser loads entries from the verified asset prefix. A failed optional slot is reported without making unrelated contributions unavailable.

React, stores, CodeMirror, components, and security helpers are externalized so the browser uses the host's shared instances. Server handlers and credentials are not browser build inputs.

The server picks up synchronized build pointers; it does not compile a replacement during a request. A missing new build can leave the previous publication active. Inspect sync notices rather than treating an old working page as proof that the new composition was built.

## Serving and development

Production serving delivers the SPA/PWA assets and proxies `/api` HTTP and scoped `/ws` protocol upgrades to the configured headless endpoint. Pairing and signed publication are headless remote-runtime responsibilities, not a second server plugin host in Po Web.

Use `--assets` or `PO_WEB_DIST` for an explicit SPA directory. Use `--headless-url` and `--headless-token` for an existing upstream; otherwise `po-web` owns its child.

Vite can compile browser entries from `PO_WEB_PLUGIN_ROOTS` for development. Point its API proxy at the Po Web presentation listener, which supplies the headless credential. See [Develop](getting-started.md#develop) for the recipe. Rebuild a changed server package separately. Running sessions retain loaded server code until an explicit supported reload or replacement; refreshing a browser is not a server reload.

See [Getting started](getting-started.md), [Package APIs](package-apis.md), and [Remote security](security.md) for signed-byte verification and bootstrap limits.
