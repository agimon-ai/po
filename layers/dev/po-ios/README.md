# @agimon-ai/po-ios

Lease iOS simulators from a machine-wide pool, install and launch apps, inspect accessibility, interact, capture screenshots and read logs. Paired physical phones support a narrower, explicitly approved workflow.

Requires Node.js 24 or newer, macOS, Xcode and an installed iOS simulator runtime.

## Enable and use

The repository preset already defines and selects `ios` in `copilot`; the `po init` seed does not. If your configuration has no `ios` layer, define one with `packages: ['@agimon-ai/po-ios']`. Append `ios` to your preset’s existing layers if needed, then run `po sync`.

Read the [iOS guide](src/prompts/codemode-how-to-ios/SKILL.md), discover `ios`, then use code mode:

```ts
await ios.acquire({ label: 'login flow' });
try {
  const { bundleId } = await ios.install({ path: '/abs/Build/Products/Debug-iphonesimulator/App.app' });
  await ios.launch({ bundleId });
  await ios.screenshot();
} finally {
  await ios.release();
}
```

Input acknowledgement is not UI completion. Use `waitFor` after actions and release the lease when finished.

Activity shows devices, lease ownership and the latest registered build. **View screen** opens the session's leased simulator without replacing the composer. Capture is authenticated and visible-only; release or ownership loss clears the image. Physical-device screen capture is unsupported.

Registered-build download and copy-link actions need available remote sharing and mint ephemeral bearer access. They never enable remote access implicitly. Downloading a ZIP or IPA does not establish installation success.

## Simulator pool

Each server elects one host-wide owner. Servers sharing a Po home coordinate leases through `po/db`; Po's simulators live under `<po home>/ios/devices`, not in the person's default set.

Configure the pool in the host's `<po home>/config.yaml`:

```yaml
ios:
  pool:
    maxBooted: 2
    maxDevices: 4
    minBooted: 0
    idleShutdownMinutes: 10
    waitTimeoutSeconds: 120
```

The smallest `maxBooted` among running servers wins. Configuration is read at activation. Settings saves do not interrupt leases or restart services; pending changes require an explicit iOS service restart.

Release uninstalls apps installed by the session and keeps the simulator warm. A dead server's devices are erased before reuse.

Accessibility and input use the resident Swift helper in `native/sim-helper`. First use builds it with `xcrun swift build` into `<po home>/ios/native/<hash>/`; `ios.helperPath` can select a prebuilt helper. Unsupported private API shapes fail explicitly. See [private API evidence and limits](native/sim-helper/PRIVATE_APIS.md).

Supported simulator trials covered portrait taps, timed swipes, US-layout ASCII typing, home and lock. Arbitrary Unicode, landscape-app touches, Siri and volume buttons return `IOS_HELPER_UNAVAILABLE`, with no clipboard or accessibility-value fallback. Unsupported text is rejected before emitting keys. An accessibility observation of a landscape interface is not proof that touch mapping works.

## Physical phones

`ios.devices()` lists CoreDevice-visible devices. `ios.acquireDevice({ udid })` requires a paired, reachable phone with Developer Mode and the person's approval. In the web iOS settings, mark the phone **Available to Po** and save before acquiring it. Phone leases share the lease table but are never booted, erased, or counted against simulator limits.

Signed app install, uninstall, launch and console capture work without a UI runner. Console logs retain at most 5,000 lines for 12 hours from a process launched with `--console`; unified system logs and process/subsystem filtering are unavailable.

For accessibility and input, set `ios.device.developmentTeam` in host configuration and connect by USB. Keep the phone unlocked and awake during startup. First use builds and installs Po's signed XCUITest runner with automatic provisioning. A saved Team ID alone does not prove signing or IPA eligibility.

The runner binds only a USB IPv4 link-local address (`169.254.*`) and requires a random per-run token. It observes the foreground app launched under the lease, otherwise SpringBoard. Release stops the runner and removes its test host before freeing the lease, leaving other apps installed. Cleanup failure retains the lease for retry.

Phone screenshots, terminate, openUrl, home, lock and Siri are unavailable through `ios`. Volume and rotation are unverified. A swipe may leave an app; visible-row changes alone do not establish content scrolling.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-ios
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
