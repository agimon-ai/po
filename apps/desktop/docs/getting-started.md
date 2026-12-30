# Getting started with Po Desktop

Po Desktop is built from the monorepo. This package is private and does not expose a library API or a standalone npm installation path.

## Prerequisites

Use Node.js 24 or newer, as required by the workspace manifest, and pnpm. On macOS, use Apple silicon with Swift 6 and the macOS 15 SDK. Install Go on `PATH` for staged builds on macOS, which build the Tailscale helper from source. Check `.github/actions/setup-monorepo/action.yml` for the exact CI toolchain versions.

Install the workspace dependencies from the repository root:

```bash
pnpm install
```

## Run the application

Use the installed Po kit to build and stage Desktop:

```bash
pnpm --filter po-desktop-app start
```

`start` builds the Electron main and preload entries, stages the desktop runtime, starts a headless `po-server`, starts the presentation-only `po-web` proxy, and launches the generated main entry. The startup window appears before readiness. Expect `web presentation serving at` after both children pass their health checks, then the cockpit replaces the loading page (not verified live). It does not provide hot reload. Stop the application normally or interrupt the command.

Desktop prefers loopback port `7533` for the web proxy and `7534` for the headless protocol. It selects free ports when either preferred port is unavailable. The Electron main process creates the short-lived attach token required by the two children and removes it during shutdown.

For an isolated checkout environment, set PO_PUBLIC_SOURCE_ROOT to a public Po checkout with built CLI and web clients, then launch with `--environment test`:

```bash
pnpm nx build po-desktop-app
pnpm --filter po-desktop-app exec electron dist/bin/main.cjs --environment test
```

`dev`, `test`, and `staging` select the checkout's built CLI and web client. Each uses `.po/<name>` for Po state and `.po/<name>/desktop` for Electron storage. Their default presentation/headless port pairs are `7633/7634`, `7733/7734`, and `7833/7834`, respectively. Host configuration can override them with `web.port` and `web.headlessPort`; ports are launch-only. Named environments require distinct, available, nonzero ports and fail if either port is occupied. Normal Desktop state and the stable Po home remain untouched. If `auth.json` or `models.json` is missing from the named environment’s agent directory, Po copies the corresponding file from `~/.po/agent` when available. The copies can contain credentials; do not commit them.

## Run focused checks

From the repository root:

```bash
pnpm nx run po-desktop-app:lint --skip-nx-cache
pnpm nx run po-desktop-app:typecheck --skip-nx-cache
pnpm nx run po-desktop-app:build --skip-nx-cache
pnpm nx run po-desktop-app:test --skip-nx-cache
pnpm nx run po-desktop-app:test-runtime --skip-nx-cache
pnpm nx run po-desktop-app:test:e2e --skip-nx-cache
```

- `test` covers child argument construction, process runtime selection, window restrictions, runtime staging, and native host policy.
- `test-runtime` stages the bundled runtime (`build:runtime`) and runs the staged-runtime integration suite (`vitest.runtime.config.ts`).
- `test:e2e` launches the generated Electron entry against fixture headless and web children and verifies the application shell.

## Build a release artifact

Run the package target through Nx so its dependency builds execute. If packaging with macOS notarization credentials, get approval before running it: the build can submit the artifact to Apple. Signing and notarization are not verified live.

```bash
pnpm nx run po-desktop-app:package
```

Release artifacts are written under `apps/desktop/release`. Packaging builds for the host operating system and architecture only, especially on macOS where nested executable signing and Apple notarization run as part of packaging.

For supported platform targets, artifact layout, signing inputs, and the absence of an in-app updater, read [Runtime and packaging](./runtime-and-packaging.md).

### Package Po Test

The separate test flavor uses bundle ID `ai.agimon.po.test`, product name **Po Test**, Po home `~/.po-test`, and Electron storage `~/.po-test/desktop`. It runs its own bundled runtime without a checkout and installs beside stable Po, with its own macOS permission grants. Its environment comes from signed package metadata; launcher flags are rejected in packaged builds.

With signing credentials configured and approval to submit to Apple's notarization service:

```bash
pnpm nx run po-desktop-app:package:test
```

The target requires `CSC_NAME`, reuses the existing nested signing and electron-builder notarization settings, and always passes `--publish never`. Default output is `apps/desktop/release-test`. When `PO_DESKTOP_OUTPUT_DIR` names a custom root, test artifacts go in its `test` subdirectory to keep stable output separate. Do not package stable and test flavors concurrently into the shared runtime staging directory.

The target does not install the app or grant permissions. Verify signing, Gatekeeper acceptance, and stapled tickets before installation. Computer Use verification requires separately approved permissions and actions in the installed test app.

### Distribution status

`pnpm desktop:package` is the root alias for the package target above. Signing and notarization inputs are described in [Runtime and packaging](./runtime-and-packaging.md). Packaging does not publish or upload the artifacts.

Before distributing, install both final artifacts on a clean Mac without Node, pnpm, or the workspace. Verify first-run startup, computer-use permissions and actions, local and remote approval/revocation, recording playback and download, and child cleanup on quit. The automated `test-runtime` suite supplements, but does not replace, this signed-app smoke test.

## Troubleshooting

### The application never becomes ready

Desktop waits for the headless server and then the web proxy `/api/health` endpoint. If a process stops, the window offers **Try again**, **Open log**, and **Start in Safe Mode**. Safe Mode turns off optional packages until you quit Po. **Open log** shows `logs/desktop.log` in the Electron storage directory. Check that log or the terminal output for either child failure. Common causes are an incomplete runtime stage, a missing packaged entry or native binary, a sync or initialization error, or another process taking a selected port before the child binds it.

### Port 7533 or 7534 is already in use

Ordinary Desktop automatically picks a free ephemeral port when a preferred port is occupied. For named checkout environments or packaged Po Test, stop the process you own or configure a distinct `web.port` and `web.headlessPort` pair in that environment's `config.yaml`, then relaunch.

### Computer use reports unavailable

Computer Use requires a packaged Po Desktop app, not the checkout launch above, on an Apple silicon Mac running macOS 15 or newer. Confirm `computerUse.enabled` is `true` in the host configuration and grant Accessibility and Screen & System Audio Recording in macOS. Open **Settings > Permissions** to see each permission and ask macOS for it; the same page covers Microphone (voice input, and your voice in recordings), Automation, and optional Full Disk Access. Recording the screen of a USB-connected iPhone triggers a separate macOS Camera prompt (`NSCameraUsageDescription`) when you start a recording, because macOS exposes USB iPhone screens as camera devices. The headless child must also expose the typed computer-use IPC boundary. Run the Computer Use Doctor action to inspect capability availability without requesting permissions. Rerun Doctor after correcting the setting or permissions. If the helper, either permission, or the child boundary is unavailable, target discovery and activation fail closed. This recovery is not verified live.

## Next steps

- [Understand the process topology](./architecture.md)
- [Inspect runtime and release assembly](./runtime-and-packaging.md)
- [Review authority and security limits](./security.md)
