---
name: desktop
description: Run, check, package, sign, and notarize Po Desktop (the Electron app in apps/desktop). Use when the person asks to launch Po Desktop from the checkout, test a change inside Desktop, or build a Po Desktop release, not for the iOS app, the browser cockpit alone, or npm packages.
---

# Po Desktop

Po Desktop is the private Nx app `po-desktop-app` in `apps/desktop`. It is not under `packages/clients`: the old `packages/clients/po-desktop` folder holds only stale build output. Electron starts the headless `po-server` and the `po-web` proxy, then loads the proxy in its window. Read `apps/desktop/README.md` and `apps/desktop/docs/` before changing anything here.

Desktop is the only client that holds the Po Cloud launch key (`PO_WEB_CLOUD_KEY`, sent as `x-po-cloud-key`) and the Po Cloud sign-in. A plain browser on the cockpit answers `/hosts/cloud/...` with 403 `Po Cloud requires the desktop launch key.`, so test anything that touches Po Cloud sessions inside Desktop.

## 1. Run the checkout in Desktop

Build the cockpit and the Electron entries, then select a checkout environment from the repository root:

```sh
pnpm cockpit:build
pnpm nx build po-desktop-app
pnpm --filter po-desktop-app exec electron dist/bin/main.cjs --environment test
```

The named environment runs the checkout's built CLI and web client, keeps Po state in `.po/test` and Electron storage in `.po/test/desktop`. Accepted names and default ports are `dev` (7633/7634), `test` (7733/7734), and `staging` (7833/7834). Configure overrides with `web.port` and `web.headlessPort` in the selected home. Occupied selected ports fail without fallback. The local staging environment never deploys the hosted staging site. The person's normal Po and `~/.po` are not written. `pnpm --filter po-desktop-app start` runs the normal app with its own launch configuration instead.

Only one Po may own `.po/test`. When the browser test instance (`node packages/clients/po-web/dist/bin/serve.mjs --environment test`) is running, ask the person which instance to stop before launching Desktop. The agent's own session usually runs inside that instance, so stopping it ends the turn: launch from a detached script that waits a few seconds, stops the old web process and its `cli/po-cli/dist/bin/serve.mjs` child, waits for 7733 and 7734 to free, then starts Desktop. Write a handoff note to the session artifacts first, tell the person to send a message once Desktop is open, and leave the Po Cloud sign-in in Desktop's Cloud page to the person.

Rebuild plugins and use explicit reload (see `codemode-how-to-self-improve`); use selection refresh for changed selections. Checkout source watching is off unless `server.watchPackages` enables it. Reload and supervised recycling retain the selected environment. Launcher or presentation-process changes may require restarting that owned process. Ports only change on the next launch.

## 2. Focused checks

```sh
pnpm nx run po-desktop-app:lint --skip-nx-cache
pnpm nx run po-desktop-app:typecheck --skip-nx-cache
pnpm nx run po-desktop-app:build --skip-nx-cache
pnpm nx run po-desktop-app:test --skip-nx-cache
pnpm nx run po-desktop-app:test:e2e --skip-nx-cache
```

## 3. Package, sign, and notarize

`pnpm nx run po-desktop-app:package` (Nx `po-desktop-app:package`) checks the platform, stages `apps/desktop/build/runtime`, and runs `apps/desktop/scripts/packageElectron.mjs` with electron-builder `--publish never`. Build each target on its own OS and architecture: macOS arm64 DMG and ZIP, Linux x64 and arm64 AppImage and DEB. Output goes to `apps/desktop/release`, or to the absolute path in `PO_DESKTOP_OUTPUT_DIR`.

For Agimon macOS builds, use the `agimon` keychain profile for Apple notarization and the separate Developer ID certificate for code signing. Verify both on the build Mac before asking the person for setup:

```sh
export PO_DESKTOP_REQUIRE_SIGNING=1
export CSC_NAME='Developer ID Application: Agimon Pty Ltd (RYQ366PW4R)'
export APPLE_KEYCHAIN_PROFILE=agimon
security find-identity -v -p codesigning | grep -F "$CSC_NAME"
xcrun notarytool history --keychain-profile "$APPLE_KEYCHAIN_PROFILE" --output-format json | jq -e '.history | type == "array"'
```

If either check fails, report the specific failure instead of asking again for the known names. The profile name and certificate identity are not secrets. Never print, copy, or commit a password or `.p8` key. Package releases from a clean, pushed commit: `PoCommit` in the app's `Info.plist` is the checkout's `HEAD`. A Po Test build of uncommitted changes is local verification only, not a release artifact. Packaging sends the app to Apple's notary service but publishes nothing. Obtain explicit approval before submission, installation or granting Computer Use permissions.

Verify the macOS result before reporting it:

```sh
A=<unpacked>/Po.app
plutil -extract PoVersion raw "$A/Contents/Info.plist"; plutil -extract PoCommit raw "$A/Contents/Info.plist"
codesign --verify --deep --strict "$A" && spctl --assess --type execute -v "$A" && xcrun stapler validate "$A"
xcrun stapler validate <release>/Po-*.dmg
```

`spctl` must report `source=Notarized Developer ID`. The DMG itself carries no signature, so `spctl -t open` on it reporting `no usable signature` is expected.

## Standalone Po Test

The test packaging configuration produces **Po Test**, bundle ID `ai.agimon.po.test`, with its own staged runtime. It runs without a checkout, keeps its Po home in `~/.po-test` and Electron storage in `~/.po-test/desktop`, and installs beside stable Po. The packaged environment never adopts inherited checkout package maps or command overrides.

After approval to submit for notarization, run `pnpm exec nx run po-desktop-app:package:test`. Signing is mandatory for this target; reuse the Developer ID and notarization setup above. Keep stable and test staging/output separate. Verify `Po Test.app` and its own DMG with the same signature, Gatekeeper and stapling checks. The test identity needs its own human-granted Computer Use permissions. Do not infer notarization or TCC acceptance from source checks or unsigned launches.

## 4. Release (approval required)

There is no uploader and no in-app updater; `release:desktop` and `build:desktop:macos` were removed. Publishing an artifact anywhere, such as a GitHub draft release, needs the person's explicit approval in this conversation, every time. Before that, the person installs both artifacts on a clean Mac without Node, pnpm, or the workspace and checks first run, computer use permissions, approvals, recording playback, and child cleanup on quit.

## Report

Say which steps ran and which did not. Keep built, launched, signed, notarized, installed, and published separate, and never report a step as done from reading the scripts alone.
