# @agimon-ai/po-browse-tool

Browser automation runtime and MCP transport components used by `@agimon-ai/po-browse`. Po embeds this runtime and offers the `browser` code-mode namespace. Library hosts can use the tools directly or serve them over MCP.

The launch example needs a compatible Chromium browser and network access to `example.com`.

## Embed a runtime

```ts
import { callBrowseTool, createBrowseRuntime, runWithOwner, shutdownBrowseRuntime } from '@agimon-ai/po-browse-tool';

const runtime = createBrowseRuntime({ workspaceRoot: '/absolute/path/to/checkout' });
try {
  const output = await runWithOwner('my-session', () =>
    callBrowseTool(runtime.tools.browser_launch, { headless: true, url: 'https://example.com' }),
  );
  console.log(output.text);
} finally {
  await shutdownBrowseRuntime(runtime);
}
```

`callBrowseTool` validates input against the tool's schema, returns `{ text, images }`, and throws on tool errors. `livePage(runtime, entry)` returns the registered Playwright page or extension proxy. The host owns runtime shutdown and must bind an owner around operations that use session-owned pages.

Tools cover navigation, input, accessibility snapshots, screenshots, pages, profiles, network inspection, code, and Playwright specs. Read the runtime's tool definitions for current schemas. Po agents should use `discover({ namespace: 'browser' })` and the `codemode-how-to-browse` guide rather than calling underlying MCP tool names.

## Strict Chrome for Testing

For an authorized shared profile, pass `{ mode: 'extension', strictChromeForTesting: true, profileName }` to `browser_launch`. The runtime uses `chrome.chromeForTestingPath` or its managed Chrome for Testing version and the configured `extensionPath` or packaged extension. A missing selection or failed tab acknowledgement fails the launch. There is no system Chrome or Playwright fallback. Do not supply a proxy, fingerprint, recording or headless mode.

Each launch returns a new `pageId`, even on reuse. Bind operations to the session owner and returned page, not the active tab. Hosts must restrict profile access, hide browser-wide operations and close only owned pages. Tabs share the profile's cookies and sign-ins.

## Verify

Run the runtime example above. Expect a usable page: check the launched tab or its
accessibility snapshot for the **Example Domain** heading, not just a successful tool response.

## Restricted bound browsers

`createBoundBrowserBacking({ profileName, profilesDirectory, proxy?, identity? })` owns one browser. Its `view({ allowedOrigins, resolveSecret, readEnv? })` returns a restricted runtime. Construction launches nothing. Views share login state but have separate tabs, page IDs, origin policies, and secret resolvers.

Disposing a view closes its tabs. The last view saves authentication state and closes the browser, even if tabs remain. `createBoundBrowserRuntime(options)` is the one-view convenience form.

Secret redaction and the prohibition on live snapshots after secret resolution apply to the whole backing. One view leaving cannot clear those protections while another remains. Failures expose a secret-safe `reason`, not raw browser-engine error text.

Po integrations obtain views through the host's `po/browse-manager` service, which shares a backing by profile directory and name. Session disposal releases its views; activation disposal drains the manager. Restricted profile storage must remain separate from unrestricted browser profiles. If the manager is absent, an integration must fail with `browser_manager_unavailable`, not create a private fallback browser.

There is no Po profile-file lease. Old `.browse-runtime.lock` files are inert; Chrome's singleton locks still apply. Separate Po server processes do not share a browser through this service.

## MCP transports

A library host can pass its owned tools to `createServer({ tools })`, then use `StdioTransportHandler` or `StreamableHttpTransportHandler`. Start and stop the transport with the host's lifetime.

The HTTP transport takes a server factory and `{ host, port, path? }`, defaulting to `/mcp`. The factory receives request headers for host-owned authorization and routing. Browser resources belong to the application, not an individual MCP request; cleanup callbacks run on transport shutdown. Loopback host/origin checks are not a replacement for authorization on a remotely reachable listener.

## Profiles, proxies, and cleanup

Profiles retain cookies and local storage. Set `profilesDirectory` explicitly for embedded hosts. `browseOptionsFromEnv` reads standalone configuration such as `PLAYWRIGHT_PROFILES_DIR`; raw library construction does not implicitly adopt the full process environment.

`browser_launch` accepts an explicit proxy or `proxy: true`. Proxy configuration is checked in order: explicit object, the profile's YAML file, `session.yaml` when requested, then `default.yaml`. The default directory is `proxy-config` beside the profiles directory; `BROWSE_TOOL_PROXY_CONFIG_DIR` overrides it. Credentials may use `${ENV_NAME}` references. Missing referenced values fail rather than silently supplying an empty credential.

Idle cleanup does not replace owner cleanup. A session leaving or calling `browser.close()` releases its attachment; the last attachment closes a profile browser without waiting for idle expiry. Closing a tab or ending a workflow run alone does not release that attachment. The unprofiled pool closes when its last borrowing context is released. For an extension or VM browser Po only attached to, cleanup removes Po's tabs, not the person's browser process. Active recording keeps its browser and pages alive while chunks upload.

Library hosts may expose saved snippet tools. Po's `browser` namespace does not expose those tools.

## Spec evidence and failures

The spec runner bundles Playwright specs with esbuild and substitutes a supported `@playwright/test` subset. It is not the complete Playwright test runner. `testInfo.attach` accepts exactly one of `body` or `path`; evidence is copied into an owner-scoped temporary output directory and returned on the test result. Unsupported `TestInfo` properties fail with `RUN_SPEC_UNSUPPORTED_TEST_INFO_CAPABILITY`.

If launch fails, check browser installation and compatibility. If a selector fails, inspect a current accessibility snapshot before retrying. Navigation timeouts need a connectivity or page-state check. Structured errors carry recovery information where available; restricted bound failures deliberately omit engine details that could contain secrets.

## Development

From the repository root:

```bash
pnpm exec nx run-many -t lint,typecheck,build,test -p @agimon-ai/po-browse-tool
pnpm --filter @agimon-ai/po-browse-tool exec tsc --noEmit -p tsconfig.extension.json
```

The extension declaration check is separate from the production Vite build. Tests include synthetic Chromium cases, not verification of a person's signed-in browser. The package retains the upstream SDK, transports, snippets, specs, and extension assets.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
