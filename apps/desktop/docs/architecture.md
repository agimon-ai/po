# Desktop architecture

Po Desktop turns the existing browser cockpit into a native application without creating a second control plane. Electron supplies process startup, a constrained renderer, application lifecycle, release packaging, and the native computer-use host. The client-neutral headless server owns sessions and agents. Po Web only presents and proxies that server.

This split keeps browser and desktop behavior on the same protocol and session model. Desktop uses the same authenticated HTTP and WebSocket boundary as other clients, not a desktop-only transport.

## System topology

```text
Electron application
  │
  ├─ main process
  │    ├─ acquires the single-instance lock
  │    ├─ selects loopback ports
  │    ├─ starts and supervises the headless and web children
  │    └─ owns BrowserWindow and native IPC handlers
  │
  ├─ preload
  │    └─ exposes identity and bounded account operations
  │
  └─ renderer
       └─ loads http://127.0.0.1:<web-port>

headless child: po-server
  ├─ owns the session and agent runtime
  └─ exposes the authenticated HTTP and WebSocket protocol

presentation child: po-web
  ├─ serves the web shell
  └─ proxies /api HTTP and scoped WebSockets to po-server
```

The renderer loads a loopback HTTP origin instead of `file://`. The web client derives its protocol URLs from the page location and bootstraps through a service worker, both of which require an HTTP origin. The presentation proxy and headless process therefore use the same web contracts in a browser or inside Electron.

## Ownership boundaries

### Electron main process

The main process owns desktop-only concerns:

- one running desktop application instance
- loopback port selection
- headless and presentation child startup and shutdown
- health-gated window loading
- window bounds and navigation policy
- native application IPC handlers
- desktop computer-use host wiring

It does not resolve plugin composition, create additional sessions, or launch agents directly. Those operations stay in the headless server.

### Headless and presentation processes

The staged `@agimon-ai/po-cli` CLI starts with `--no-session` and exposes its client-neutral protocol. Sessions are opened through the cockpit, not created in the launcher's home directory. The server owns session state, plugins, APIs, channels, authorization, history, and the agent runtime.

The staged `@agimon-ai/po-web` CLI serves browser assets and forwards HTTP and WebSocket requests to the headless endpoint. It does not own sessions or load server extensions.

Desktop creates an attach token in the Electron user-data directory for the lifetime of the child processes. The headless child reads the token file, and the web child forwards the token to the headless endpoint. Desktop removes the file after both children stop. Named-environment port validation runs after token creation and before the cleanup handler, so an invalid port pair can leave `headless-token` behind. The next launch replaces it.

### Computer-use and org plugin library bridges

On supported macOS builds, Electron owns the native computer-use backend. Requests cross the child boundary through the typed versioned computer-use IPC protocol. Desktop attaches that bridge to the headless child only, never to the presentation proxy. If the headless child does not expose the required IPC channel, startup fails explicitly instead of falling back to a Unix HTTP transport.

Desktop also attaches `orgPluginLibraryBridge` (`src/adapters/orgPluginLibraryBridge.ts`) to the headless child over Node IPC. It handles versioned `po:org-library:request` messages (`status`, `list`, and pinned `download` verified against `org`, `name`, `version`, `sha256`, and `integrity`) with concurrency capped at 8, so the headless server can fetch signed-in organization plugins without ever receiving the Po Cloud session cookie.

### Renderer and preload

The renderer has no direct Node access. Its `poDesktop` preload bridge exposes platform/version, client-identity reads and naming, and bounded Po Cloud sign-in, status, Team (`cloud.team`), and one-use `pairingProof` (`cloud.pairingProof`) operations. The main process holds Cloud session credentials, admits every bridge call only from the cockpit's top-level frame on its loopback origin (`assertCockpitTopFrame`), admits Team calls through the identity service's route policy, and prompts the person with a native confirmation dialog (`dialog.showMessageBox`) before any `cloud.team` write or `pairingProof` call.

The Po Cloud account client uses an explicit issuer origin (`PO_DESKTOP_CLOUD_ISSUER`) and refuses the development fallback when packaged. The packaged startup filter currently strips that variable from the launch environment, so setting it in the shell does not configure a packaged app. Packaged Cloud sign-in is not verified live.

Node integration is disabled, context isolation and the Chromium sandbox are enabled, and the session partition is not persisted. New bridge methods add renderer authority and need a concrete caller and boundary review.

## Startup lifecycle

1. Electron acquires a single-instance lock, starts a new diagnostics log, and creates the native Po tray menu.
2. The main process creates the `BrowserWindow` (`show: false`, constrained web preferences), loads the in-memory startup page, and shows the window as soon as `ready-to-show` fires. The page uses bundled files only and lists the startup steps.
3. It loads the host desktop configuration. On packaged macOS, it initializes `ComputerUseHost` and watches `config.yaml`. It then creates the short-lived attach token, resolves system proxy and login-shell environment variables, and selects loopback ports (preferring `7533` for the presentation proxy and `7534` for the headless protocol, or configured ports for named environments).
4. It initializes the encrypted Po Cloud account store and starts the staged `po-server` with `ELECTRON_RUN_AS_NODE=1`, the attach token file, and the headless protocol port, attaching the page-capture bridge, `orgPluginLibraryBridge`, and (when present) the computer-use host bridge.
5. It polls the headless `/api/health` endpoint until the server answers or the startup deadline expires.
6. It starts the staged `po-web` proxy with the headless URL, attach token, and per-launch Cloud proxy key.
7. It polls the web proxy `/api/health` endpoint, locks `cockpitOrigin` and the session request-header hook, registers the Po Cloud IPC handlers, and replaces the startup page with the proxy origin.
8. Closing hides the window and minimizing leaves it running. Local agents and Calendar schedules keep running. Show Po in the tray menu, a Dock click on macOS, or a second launch restores the same window. Explicit Quit stops the presentation child, then the headless child. Po does not start at login.

Clicking the tray icon toggles the quick chat: one frameless, always-on-top 400x560 window, created on first use and kept hidden afterwards, that loads the web proxy's `/quick` route. It uses the cockpit's preload and partition, is confined to the same origin, and hides on blur, Escape or close. A failed load is retried with the cockpit's bounded backoff until the window closes. A session or Home link inside it opens the full window on that page instead. The main process stamps desktop headers and sends identity updates to the cockpit and the quick chat only. Dock, Show Po and a second launch never select the quick chat. Before the hub is ready, a click shows the startup window. Right-click opens the Show Po and Quit Po menu on macOS and Windows; Linux keeps one attached menu that also lists Quick chat.

A failed startup stays in the window (see [Recovery and Safe Mode](#recovery-and-safe-mode)). Only a failure to read the bundled startup files, before there is a window, shows an error dialog and quits. Failures during child startup stop owned children and remove the attach token; the earlier named-port validation exception is noted above. If either child exits while the other is starting, startup fails at once. After readiness, the launcher supervises each child on its own: a deliberate recycle restarts immediately, a crash, spawn failure or three missed health probes in a row restart with bounded backoff, and a crash or recycle loop stops automatic restarts for that child. The presentation is probed on the page it serves itself, because its `/api/health` answers for the headless server. State changes (`Starting`, `Healthy`, `Suspect`, `Restarting`, `Degraded`) are written to the diagnostics log as `child-state` lines. `Degraded` also stops the hub and brings the startup page back. Shutdown cancels pending restarts and stops the proxy before the headless server.

## Recovery and Safe Mode

`createStartupRecovery` (`src/services/startupRecovery`) decides what the startup page shows and which of its buttons work.

- **Failed start:** the page offers **Try again**, **Open log**, and **Start in Safe Mode**. Failed starts are remembered in `startup-crashes.json` between launches. The third in a row within 30 minutes makes Safe Mode the primary choice. A normal start that succeeds clears the record.
- **Crash loop after startup:** when supervision gives up on either process, Desktop stops the hub and offers Safe Mode at once.
- **Safe Mode:** Desktop adds `--safe-mode` to the headless server's arguments, which turns off optional packages. The choice is held in memory and covers every restart until Po quits, including **Try again** after a failed Safe Mode start. The next launch is normal.

The page has no scripts and no bridge. Each button submits a form to a fixed `po-recovery:` address. The main process always cancels that navigation, and runs the action only when its own startup page is loaded and currently offers it.

When a renderer dies, its window loads the same route in a new renderer, with the backoff and crash limit of the child restart policy. Neither process restarts. When the cockpit reaches the limit or stops responding, a native prompt offers **Wait** or **Reload**. A quick chat window that reaches the limit is discarded, and the next click creates another.

On wake or unlock, Desktop rereads the system proxy for its windows, probes both processes at once, and raises the page's `online` event, which makes the web client reconnect immediately. The two processes keep the proxy settings they started with.

## Window and navigation model

The application starts with an in-memory loading page, then replaces it with the web proxy after both process health checks succeed. The window uses fixed initial and minimum dimensions. The application does not persist window bounds.

Main-frame navigation is restricted to the initial proxy origin. New windows are denied. HTTPS links to other origins are handed to the operating system browser only after URL parsing and protocol checks. Other schemes remain blocked.

This policy limits common renderer escape paths, but it does not make the served cockpit content harmless. The proxy, headless server, and renderer still form one application trust boundary.

## Related guides

- [Getting started](./getting-started.md)
- [Runtime and packaging](./runtime-and-packaging.md)
- [Security](./security.md)
- [Web architecture](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/architecture.md)
