# Desktop security

Po Desktop combines three trust domains: Electron's renderer, a loopback cockpit, and local agent processes. Security depends on keeping their authority distinct. Renderer restrictions reduce the impact of web-content compromise, but they do not contain the cockpit or the agents that the cockpit launches.

## Trust model

```text
untrusted or mixed-origin web content
  │ blocked navigation / external-browser handoff
  ▼
Po renderer
  │ narrow preload contract
  ▼
Electron main process
  │ starts and supervises
  ▼
loopback cockpit
  │ creates sessions
  ▼
agent processes with current-user authority
```

The application trusts its packaged Electron code and staged cockpit runtime. It treats arbitrary renderer navigation as untrusted. The operating-system user remains the ultimate authority boundary for the cockpit and agent processes.

## Renderer containment

The BrowserWindow enables:

- context isolation
- Chromium sandboxing
- disabled Node integration
- disabled webview tags
- an in-memory Electron session partition

The preload exposes platform/version, client-identity reads and naming, and bounded Po Cloud sign-in, status, Team (`cloud.team`), and one-use `pairingProof` (`cloud.pairingProof`) calls. Cloud session credentials remain in the main process and presentation proxy, never in renderer JavaScript. Preload does not expose arbitrary filesystem, shell, process, or general IPC access.

Every bridge IPC handler runs behind `assertCockpitTopFrame`: the main process checks Electron's `senderFrame` directly and refuses calls from embedded frames or from any origin other than the active loopback `cockpitOrigin`. Sensitive account operations (`cloud.team` writes where `method !== 'GET'` and all `pairingProof` requests) also require explicit approval in a native main-process confirmation dialog (`dialog.showMessageBox`) that renderer code cannot draw or dismiss.

These settings reduce direct access from renderer JavaScript to Electron and Node. They are defense in depth, not proof that the cockpit origin is safe. A renderer compromise can still act with the current cockpit user's web capabilities and send requests available to that origin.

## Navigation and external links

The startup page is local, has no scripts, and gets no bridge access: its recovery buttons are fixed `po-recovery:` addresses that the main process cancels and matches against a closed list. The cockpit cannot use them.

Main-frame navigation is allowed only within the initial cockpit origin. New window creation is denied. A parsed `https:` URL targeting another origin may open in the user's default browser. Other URL schemes are not handed to the external browser.

This keeps external content out of the privileged application window. It does not assess whether an allowed HTTPS destination is trustworthy once opened in the external browser.

## Loopback is a host boundary, not authentication

The desktop cockpit binds to `127.0.0.1`. This prevents direct network exposure on other interfaces, but any process running as the same user can generally connect to the loopback service. Local mode should not be described as authenticated isolation from hostile local software.

Desktop does not add a second authentication system. The headless runtime owns remote authentication; the web proxy forwards requests. When remote access is enabled, the existing pairing, device cookie, passkey step-up, channel sealing, and tunnel policies apply unchanged. Their precise protections and exceptions are documented in [Web security](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/security.md).

## Process authority

The Electron main process, the headless server, presentation proxy, and agents run as the current operating-system user. Agents may read files, run commands, and access credentials available to that user, subject to Po's own tool and package policies.

The renderer sandbox does not extend to those child processes. `ELECTRON_RUN_AS_NODE=1` changes how Electron's executable starts them, not what permissions they receive.

Treat a plugin, layer, or agent package as executable code. Packaged catalogs make code available offline; they do not make that code safe.

## Runtime integrity

Desktop releases stage their runtime instead of resolving core application files from arbitrary workspace paths at startup. Required runtime entries are validated during the build.

- `cloudflared` is downloaded from a pinned Cloudflare release and checked against a platform-specific SHA-256 digest before staging.
- `tailcat` (BSD-3-Clause, `LICENSE` staged beside it) is pinned to one upstream commit shared with the iOS `CTailcat.xcframework`. Linux targets download the release tarball and check its SHA-256 digest. Tailcat publishes no macOS binary, so darwin-arm64 builds it from the pinned commit with `go build` (the checkout's `HEAD` must equal the pin and `go.sum` verifies every module), and `afterPack` signs it with the other Mach-O files. Packaging on macOS therefore needs the Go toolchain.
- On macOS arm64, `agent-desktop` and `agent-desktop-macos-helper` come from the pinned `vercel-labs/agent-desktop@v1.3.1` release (`scripts/fetchAgentDesktop.mjs`), which verifies SHA-256 digests of the release archive, both extracted executables, and `agent-desktop.LICENSE` before packaging (`--check` re-verifies before every release build).
- On macOS arm64, `po-computer-use-helper` is compiled directly from workspace Swift source (`apps/desktop/native/macos-computer-use/`).

On macOS, native files, offline `.tgz` catalog Mach-O payloads, and the enclosing application are code-signed with hardened runtime, then the release is configured for notarization. These measures provide provenance and tamper detection for distributed artifacts. They do not prevent signed code from misusing user-granted authority or protect an unsigned local development build.

## Computer-use boundary

Desktop contains a bounded host protocol for macOS computer-use operations. Its policy is designed around semantic actions instead of arbitrary shell input, with session-bound grants, expiry, sequencing, and emergency-stop handling. An owner approves once from a signed-in client. There is no second native confirmation, and the server remains responsible for remote step-up policy.

The signed arm64 macOS backend pairs `po-computer-use-helper` (window discovery and ScreenCaptureKit recording) with `agent-desktop` (semantic Accessibility snapshots and actions, invoked with fixed `argv`, a stripped environment, and strict versioned JSON envelope checks). It performs a capability probe before Desktop use is reported as available, discovers only visible application windows through Accessibility and Core Graphics, exposes a bounded semantic Accessibility snapshot, and accepts only these 14 typed actions: `press`, `focus`, `set_value`, `scroll`, `perform` (validated native `AX*` accessibility action names such as `AXShowMenu`), `launch`, `expand`, `collapse`, `toggle`, `check`, `uncheck`, `select`, `scroll_to`, and `type`. It has no coordinate, raw keyboard-event, shell, or system-audio fallback.

Before approving, review the target (one window or the whole desktop), duration, reason, recording notice, optional window trace, and who can access the session artifacts. The card says screen and audio recording is on; it does not name the microphone. When Po has Microphone access, recording also captures the default microphone and mixes it into the audio track.

Window capture uses the verified window filter. Whole-desktop recording has no window exclusions on the captured display, even when a window is not available for semantic control. A window grant with trace approval can keep bounded JSONL action metadata and up to 32 PNGs of the approved window. Stop returns a typed MP4 artifact with `audioScope` `target_application` or `target_application_and_microphone`; the server copies it into its restricted recording store. Temporary helper staging files are sensitive and subject to the helper's retention policy. Capture and playback are not verified live; verify both audio sources in a signed packaged build before release.

To end control, stop from Activity, press **Cmd+Shift+Esc** on the Mac, or use Po Desktop’s **Computer Use > Stop Computer Use** menu.

Po reads Accessibility, Screen Recording, Microphone, and Full Disk Access without prompting. **Settings > Permissions** shows each one and asks macOS only when the person chooses: the system prompt where macOS still offers one, otherwise the matching **System Settings > Privacy & Security** pane. Automation has no overall state; macOS asks once for each app Po or an agent controls. Asking from a paired device needs the same step-up as computer-use activation, and the prompt appears on the Mac running Desktop. If Accessibility or Screen Recording is missing, discovery and activation fail closed.

Desktop also declares `NSCameraUsageDescription` because macOS treats a USB-connected iPhone screen as a camera device. macOS prompts for Camera access only when you explicitly start a USB iPhone screen recording.

## Data locations

Electron's `userData` directory holds desktop-owned cache data and these files, written with mode `0600`:

- `headless-token`: short-lived attach token connecting the presentation proxy to the headless process; removed on normal shutdown and replaced on the next launch.
- `cloud-account.bin`: opaque Po Cloud account session state encrypted through Electron `safeStorage` (the operating-system keychain).
- `client-device.json`: persistent desktop device identity metadata (ID and display name).
- `startup-crashes.json`: up to three times at which Po recently failed to start.
- `logs/desktop.log` and `logs/desktop.previous.log`: what Desktop and its two processes printed, about 5 MB each at most. It is the same text as the terminal output and stays on this computer. Read it before sharing it: process output can name files and sessions.

The BrowserWindow session partition is in memory, so Electron does not intentionally persist renderer session storage through a `persist:` partition. This is not a general data-erasure guarantee. The headless server, proxy, browser engine, logs, providers, tools, and agents may write data through their own storage paths.

## Operational guidance

- Install release artifacts only from a trusted distribution source and verify platform signatures where available.
- Keep remote access disabled unless it is required.
- Treat quick-tunnel mode according to the web security guide's documented limitations.
- Review plugins and layers before enabling them.
- Grant macOS Accessibility and Screen Recording only when computer use is required. Grant Microphone for voice input; it also adds your voice to computer-use recordings. Full Disk Access is optional.
- Use a dedicated operating-system account when agent access must be separated from personal files or credentials.

## Related guides

- [Desktop architecture](./architecture.md)
- [Runtime and packaging](./runtime-and-packaging.md)
- [Web security](https://github.com/agimon-ai/po/blob/main/packages/clients/po-web/docs/security.md)
- [Trust and data boundaries](https://github.com/agimon-ai/po/blob/main/docs/security.md)
