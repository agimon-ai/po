# Desktop runtime and packaging

A Po Desktop release is not only an Electron main bundle. It must carry a runnable cockpit, browser assets, the Po CLI, runtime packages, and platform-native helpers. The build assembles those parts into one versioned application artifact while preserving their existing process boundaries.

## Artifact model

The package produces four output areas:

```text
apps/desktop/
  dist/
    bin/
      main.cjs
      preload.cjs
    assets/                       startup icon, theme, and Bamboo backdrop assets
  build/
    native/
      po-computer-use-helper      compiled Swift arm64 macOS helper
      po-computer-use-sound       the same helper, for listening
      po-computer-use-recorder    the same helper, for recording
    agent-desktop/
      agent-desktop               verified vercel-labs/agent-desktop CLI (macOS arm64)
      agent-desktop-macos-helper  verified agent-desktop macOS helper (macOS arm64)
      agent-desktop.LICENSE       verified upstream license
    runtime/
      po-web/                     staged web package and browser assets
      po/                         staged CLI, headless server, and Po runtime
      node_modules/               runtime packages and platform helpers
      catalog/                    installable Po package archives (.tgz)
      vendor/                     cloudflared and tailcat payloads
  release/                        stable installer and archive artifacts
  release-test/                   Po Test flavor artifacts (package:test)
```

The exact nested files are build outputs, not public import paths. The stable contract is that the Electron entries live in the application archive while executable runtime and native resources are copied beside it under Electron's `Resources/` directory (`Resources/runtime/` and `Resources/native/`).

## Build pipeline

### Electron entries

`tsdown` compiles the main process and preload into CommonJS entries. The application manifest points Electron at `dist/bin/main.cjs`.

The renderer is not compiled here. It is the normal `@agimon-ai/po-web` build served by the staged cockpit.

### Runtime staging

The installed @agimon-ai/po-runtime-bundle command stages Po and Po Web with their normal dependencies, including Vite. It uses the published server entries without patching package code. PO_RUNTIME_OUT_DIR overrides the default build/runtime destination.

The staging step validates required entry points and executable targets. Missing or ambiguous artifacts fail the build instead of producing a partially runnable desktop application.

The catalog uses pinned registry archives or local candidates from PO_PUBLIC_CANDIDATE_TARBALL_DIR. The runtime synchronization path installs the selected Po composition from these packaged `.tgz` archives so it never depends on a source checkout or workspace `node_modules` on the user's machine. Po installs them with its built-in package manager (upm) into `~/.po/runtime`; the runtime carries no npm.

### Native helpers

Platform-native executables and add-ons must remain outside Electron's asar archive because the operating system needs to execute or load them directly. electron-builder copies the staged runtime into `Resources/runtime/` and the macOS native helpers into `Resources/native/`.

- **`cloudflared`**: downloaded by `@agimon-ai/po-runtime-bundle` for the current packaging platform from a pinned release and checked against a platform-specific SHA-256 digest before acceptance.
- **`tailcat`**: staged by `@agimon-ai/po-runtime-bundle` (`downloadTailcat.mjs`) into `vendor/tailcat/` with its `LICENSE` and exposed to the server as `PO_TAILCAT`. Linux uses the pinned release tarball checked against its SHA-256 digest; darwin-arm64 is built with `go build` from the pinned commit, so macOS packaging needs Go on `PATH`. The same commit pins the iOS xcframework; bump both together.
- **`po-computer-use-helper`** (macOS arm64): compiled from workspace Swift source (`apps/desktop/native/macos-computer-use/`) in release mode for arm64 by `scripts/buildMacComputerUseHelper.mjs` into `build/native/po-computer-use-helper`. Two copies, `po-computer-use-sound` and `po-computer-use-recorder`, sit beside it: macOS knows a capture client by its file, and two processes from one file cut off each other's connection.
- **`vercel-labs/agent-desktop@v1.3.1`** (macOS arm64): downloaded from the pinned GitHub release by `scripts/fetchAgentDesktop.mjs`. The script verifies SHA-256 digests for the release archive and for each extracted file (`agent-desktop`, `agent-desktop-macos-helper`, and `agent-desktop.LICENSE`) into `build/agent-desktop/`. `package` and `package:test` re-run `--check` before packaging.

The build never substitutes an unverified binary.

## One Electron binary, two modes

The cockpit and agent descendants are launched with:

```text
ELECTRON_RUN_AS_NODE=1
```

The Electron runtime then behaves as Node for those child processes, avoiding a separately shipped Node executable. On macOS the launcher prefers Electron's background helper executable when present, so child processes do not appear as separate Dock applications.

This reuse is an implementation choice, not a privilege boundary. The child processes still have normal Node authority under the current user.

## Runtime environment

The launcher constructs a controlled environment for the headless server and presentation proxy:

- packaged server, Po, web, catalog, resource, and binary paths
- `NODE_USE_ENV_PROXY=1`, with `HTTPS_PROXY` and `HTTP_PROXY` filled from the system proxy (Electron's `session.resolveProxy`) when they are unset, and loopback added to `NO_PROXY`
- on packaged macOS, environment captured once from the person's login shell (`$SHELL -ilc`), then filtered by the configured `desktopEnvironment` policy. If capture fails, it filters the inherited environment instead
- `--max-old-space-size=10240` for the headless server unless `NODE_OPTIONS` already sets a `--max-old-space-size` flag
- `--use-system-ca` for the headless server, so a private certificate authority in the system store is trusted
- selected loopback ports
- a short-lived attach token in Electron's user-data directory, written before named-environment port validation. An invalid port pair can leave the file behind until the next launch replaces it.

The `desktopEnvironment` policy can restrict inherited variables with `inherit`, `includeOnly`, and `exclude`, then apply explicit `set` values. Core startup variables always pass. Desktop reads the host configuration with the strict `readPoConfig` reader. Invalid policy values fail startup rather than falling back to core-only inheritance. Runtime construction drops inherited `PO_*` switches except `PO_APNS_*` and `PO_FCM_*` host credentials, then supplies its own runtime paths. The per-launch Cloud proxy key goes only to the presentation child, never the headless child. The main process resolves the Po Cloud account issuer from `PO_DESKTOP_CLOUD_ISSUER`, but packaged startup filters out that inherited variable and disables the development fallback. See [Architecture](./architecture.md#renderer-and-preload).

The server imports the bundled runtime's packages in place. They are an immutable host payload: writing content snapshots into the app would invalidate its signature, and fails when it runs from a read-only disk image. Packages outside that payload, including repository-local packages, keep the usual content-snapshot and reload behavior.

## macOS signing and notarization

macOS packages contain nested Mach-O binaries in `Resources/runtime/`, `Resources/native/`, and offline `.tgz` archives under `Resources/runtime/catalog/`. The `afterPack` hook (`scripts/signHubBinaries.cjs`) signs them from the deepest components outward before electron-builder signs the enclosing application:

1. discovers staged Mach-O files and native modules across `Resources/runtime/`, plus `po-computer-use-helper` and its two copies, `agent-desktop`, and `agent-desktop-macos-helper` under `Resources/native/`
2. sorts them deepest-first and signs each with hardened runtime (`--options runtime --timestamp`) and strict `codesign --verify` (using `entitlements.helper.mac.plist` for `po-computer-use-helper` and its copies, `entitlements.mac.plist` for runtime binaries, and no custom entitlements for `agent-desktop` binaries)
3. unpacks each `.tgz` archive in `Resources/runtime/catalog/`, signs any nested Mach-O binaries deepest-first with `entitlements.mac.plist`, and repacks the archive with `--no-xattrs` so Apple notarization accepts the offline sync archives

`electron-builder.yml` excludes `/Contents/Resources/runtime/` from `electron-osx-sign` via `signIgnore` because `afterPack` has already signed every Mach-O binary and catalog archive inside it, and the enclosing bundle seals the remaining files as resources.

Release signing, notarization, and packaging use these environment variables:

- `CSC_NAME` or `APPLE_SIGNING_IDENTITY` (signing identity; `CSC_NAME` is required whenever signing is enforced)
- `CSC_LINK` and `CSC_KEY_PASSWORD` (certificate import inputs for electron-builder)
- `APPLE_KEYCHAIN_PROFILE` (preferred notarization profile) or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, and `APPLE_TEAM_ID`
- `PO_DESKTOP_REQUIRE_SIGNING` (`1` or `true` fails the build if `CSC_NAME` is missing; always enforced for `package:test`)
- `PO_DESKTOP_OUTPUT_DIR` (absolute path overriding the default `release/` output directory; `package:test` writes into its `test/` subdirectory)

Local development can build unsigned output when `PO_DESKTOP_REQUIRE_SIGNING` is unset. A distributed macOS artifact requires release credentials and successful notarization.

## Platform targets

The current electron-builder configuration produces:

| Platform | Architecture | Formats       |
| -------- | ------------ | ------------- |
| macOS    | arm64        | DMG, ZIP      |
| Linux    | x64          | AppImage, DEB |
| Linux    | arm64        | AppImage, DEB |

Windows and macOS x64 are not supported release targets. Build producers reject unsupported platform and architecture pairs before producing an artifact.

## Updates and compatibility

The application contains no in-app updater implementation. A new version is delivered as a new whole-application artifact. Documentation and release automation must not imply an automatic update channel until one is implemented and verified.

Because the runtime is staged with the application, the shell, server, Po code, and packaged catalog form one tested desktop generation. User data remains outside the application bundle. Replacing the application therefore replaces its runtime generation without relocating normal user state.

## Related guides

- [Desktop architecture](./architecture.md)
- [Getting started](./getting-started.md)
- [Security](./security.md)
- [Po architecture](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#extensions)
- [Web bundle model](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/bundle.md)
