# Po Desktop

Po Desktop packages the Po cockpit as an Electron application. It starts the client-neutral `po-server` process and the presentation-only `po-web` proxy, then loads the proxy in the native window. Electron owns application startup, the native window, and desktop-only host integration.

Closing or minimizing the window leaves local agents and Calendar schedules running. Click the Po icon in the menu bar or system tray for a quick chat with the sessions that are working or were used in the last 15 minutes; it hides when you click away. Right-click the icon for **Show Po** and **Quit Po** (on Linux all three are in its menu). The Dock on macOS also reopens the window. **Quit Po** stops both local processes. Po does not start at login.

The package is workspace-private and produces macOS arm64 and Linux x64/arm64 release artifacts (it is not published to npm).

## Run from the workspace

You need Node.js 24 or newer and pnpm. On macOS, build on Apple silicon with Swift 6, the macOS 15 SDK, and Go on `PATH` for the staged runtime.

From the repository root:

```bash
pnpm install
pnpm --filter po-desktop-app start
```

`start` builds the Desktop entries and stages the runtime. The window opens before the hub is ready. Look for `web presentation serving at` in the terminal and the cockpit replacing the loading page (not verified live).

See [Desktop getting started](./docs/getting-started.md) for port defaults, named checkout environments, tests, and release packaging. For the web-only path, follow [Po getting started](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch) and open the URL Po prints.

## Architecture

Electron supervises the staged `po-server` headless runtime and `po-web` presentation proxy, running both children with Electron's executable in Node mode (`ELECTRON_RUN_AS_NODE=1`) so releases do not carry a separate Node binary.

Read [Architecture](./docs/architecture.md) for process topology, ownership, and lifecycle details. Read [Runtime and packaging](./docs/runtime-and-packaging.md) for the staged runtime, native helpers, signing, and artifact model.

## Security boundary

The renderer is sandboxed with context isolation enabled and Node integration disabled. Preload exposes platform/version, client identity, and bounded Po Cloud account, Team, and `pairingProof` operations, gated by a top-frame loopback IPC check and native confirmation dialogs for sensitive writes. Cloud session credentials stay in the main process and proxy. Navigation remains on the web proxy origin; external HTTPS links open in the system browser.

These controls reduce renderer privilege without sandboxing the headless server, proxy, or agents. Those processes run with the user's operating-system authority, and other local processes can reach the loopback listeners. The headless runtime owns remote authentication and transport policy; the web proxy forwards requests.

Read [Security](./docs/security.md) for the complete boundary and its limitations.

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
