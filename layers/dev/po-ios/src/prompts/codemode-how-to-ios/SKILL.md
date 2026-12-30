---
name: codemode-how-to-ios
description: 'Run and drive iOS apps on leased simulators from a pool shared by every Po session, or on an approved phone. Use to install a build, launch it, read and act on its accessibility tree, take screenshots, record the screen or read its logs; release the device when done.'
---

# Use iOS simulators

The `ios` namespace is a global in every code-mode `exec` script. Run `discover({ namespace: 'ios' })` for the full declarations. It needs a Mac with Xcode and an iOS simulator runtime; elsewhere calls throw `IOS_UNSUPPORTED_HOST`.

## The pool

Servers using the same Po home share pool state through `po/db`. Each server elects one host-wide pool owner, including when a workspace selects iOS. Po creates and owns simulators in its own device set; the person's own simulators are never touched. The person sets the size in `<po home>/config.yaml` under `ios.pool` (`maxBooted`, `maxDevices`, `waitTimeoutSeconds`); the owner reads it once per activation.

- `ios.acquire()` leases a device and returns `{ leaseId, udid, name }`. Calling it again returns the same lease, so a session holds one device unless it passes `separate: true`. Subagents share their root session's lease.
- When the pool is full, `acquire` queues in order. When the wait runs out it throws `IOS_POOL_BUSY` with who holds what. Do not loop on it; tell the person, or release a device you hold.
- Always `ios.release()` when you finish. Release uninstalls the apps you installed and keeps the device warm for the next session. Pass `reset: 'erase'` only when the device state itself is suspect.
- Every other call takes an optional `leaseId`; omit it while you hold one device.

## Workflow

```ts
const lease = await ios.acquire({ label: 'checkout flow' });
const { bundleId } = await ios.install({ path: '/abs/path/Build/Products/Debug-iphonesimulator/App.app' });
await ios.launch({ bundleId });
await ios.screenshot();
const { lines } = await ios.logs({ process: 'App', lastSeconds: 30 });
await ios.release();
```

## Register a produced build

Registration is explicit producer intent, never inferred from an `.ipa` extension or the artifact list.
Call `const { path } = await ios.buildDirectory()` for this session's host-owned artifact destination.
Save an already-produced build file under that directory, finish writing it, then call
`await ios.registerBuild({ artifactPath: 'App.ipa', name: 'My app.ipa' })` using a relative path.
The returned opaque ID and artifact reference are durable metadata, not a public URL.
Registration does not build, sign, release, install, or prove signed-IPA eligibility. Install remains unavailable
for this download handoff. Do not run signing or release commands unless separately authorized.

Download, Copy and Open are explicit person actions in Activity. Only those actions may request the
short-lived download link. Do not publish links during registration, put bearer URLs into logs, transcripts
or persistent state, or use ordinary `shareFile` to bypass its 25 MiB cap. If the file changes, disappears,
or the host refuses its ownership, register a newly completed build instead of retrying the old ID.

## Looking and acting

Prefer the accessibility tree to screenshots: it is smaller, exact, and gives you refs to act on.

```ts
const { elements } = await ios.observe(); // visible elements: ref, role, label, value, id, frame
await ios.tap({ label: 'Sign in' }); // or { ref }, or { role: 'Button', nth: 1 }, or { x, y }
await ios.type({ label: 'Email', text: 'a@b.co', submit: true });
await ios.waitFor({ label: 'Welcome' }); // default poll budget: 10 s
await ios.settle(); // until the screen stops changing
await ios.swipe({ direction: 'up' }); // finger moves up, content scrolls down
```

- Labels match as case-insensitive substrings, literally. When several match, `IOS_AMBIGUOUS` lists up to five with their `nth` and `ref`; pick one instead of guessing.
- A ref is valid while its element stays on screen. `IOS_ELEMENT_STALE` means it left: observe again.
- Coordinates are screen points, the same units as element frames.
- Secure text fields never report their value.
- The simulator native backend supports US-layout ASCII typing, including shifted punctuation and return. Arbitrary Unicode text is unavailable there and rejected before any keys are emitted. Do not substitute clipboard insertion or AX value replacement.
- On simulators, only `home` and `lock` buttons have verified native mappings. Siri and volume buttons fail explicitly.
- `IOS_HELPER_UNAVAILABLE` means the requested native capability is unavailable, not necessarily every helper operation. Explain the specific limitation; do not retry blindly or claim success. Install, launch, screenshots and simulator logs remain independent of the helper.
- Current evidence is Xcode 27.1 / iOS 26.5. Supported built-layer simulator workflows and three immediate reinstall/launch cycles passed. Separate native trials checked A-only tap/text and B-only taps on two portrait simulators. Live child borrowed-lease acceptance remains unverified. Input acknowledgment is not UI completion: use `waitFor` for the expected screen, especially after lock transitions.
- `observe` works on a landscape app interface, but `tap` and `swipe` there fail with `IOS_HELPER_UNAVAILABLE`: no tested touch mapping reached it. Tell the person instead of retrying with transformed coordinates.
- First observation can build the native helper. Allow a longer `exec` deadline for first use. Poll timeouts do not interrupt an in-flight helper build or observation.

### Profile values and secrets

Use references, never read a credential into the script:

```ts
await ios.type({ label: 'Email', text: '{{ env.LOGIN_EMAIL }}' });
await ios.type({ label: 'Password', text: '{{ secrets.PASSWORD }}', submit: true });
```

- Only the selected profile's declared `env` is readable, not arbitrary process environment. `secret` and `secrets` both name profile aliases, including explicitly configured vault-backed aliases. Existing `${env.NAME}` / `${secret.NAME}` references also work.
- Interpolation only: no Liquid tags, filters, computed paths, nesting or recursive expansion. Missing names, malformed references, more than 16 references and oversized inputs fail, never type unresolved text. Native typing limits still apply to the rendered text.
- Secrets require the alias's `input` purpose and an exact app bundle ID in `allowedTargets.ios`. The native helper proves the actual foreground app, rechecks after resolution, and checks the bound app at input dispatch. A remembered `ios.launch` is not proof. On phones the app must also have been launched under this lease and still be foreground.
- An older helper or a simulator whose native foreground app process cannot be mapped to its `.app` bundle refuses secret input. Report the limitation. Never replace a reference with a literal secret or weaken target checks.
- A secret-input attempt fences capture before credentials are resolved, waits for pending device reads, and stops an existing recording. Afterwards screenshots, live-view frames, recording, logs and accessibility observation are suppressed by a durable shared device quarantine, including across server restarts and lease reuse. Only a verified simulator erase clears it; phone release and app cleanup do not. Inspect the screen and plan any follow-up before entering the secret. Do not bypass the fence through shell commands, raw helper calls or another surface.
- A profile switch, cancellation, missing target authorization or changed foreground app aborts template input. Errors do not echo the resolved value. Do not retry an uncertain native action blindly.

### Big screens

`observe` has no limits by default and never shortens text. A result above `inlineMaxBytes` (default 10000 UTF-8 bytes) comes back as `{ snapshotId, screen, truncated, savedPath, lineCount, bytes }` with no `elements`. The file has a `# snapshotId=...` header, then one element per line: `ref role "label" value="..." id="..." x,y wxh`, text JSON-quoted. Read it by range with `read({ path: savedPath, offset, limit })` or search it with `grep`; do not load it whole into a script.

- Narrow first: a `label`, `role` or `id` query filters before the size check, so a targeted observe usually stays inline.
- `output: 'inline'` or `'file'` forces the mode. `maxLabel` shortens label, value and id in the result only; refs still act on the full element.
- `maxElements`, `maxDepth` (levels of emitted elements) and `maxScanned` (raw nodes read) bound the tree itself. `truncated: true` means one of them cut elements, never otherwise.
- `IOS_OBSERVE_TOO_LARGE` means even the file would pass the 8 MiB transport. Observe again with `maxElements` or `maxScanned`. If an action (`tap` by ref or query, `waitFor`, `settle`) throws it, observe with limits to find the frame and tap `{ x, y }`, which never reads the tree.

### Screenshots and recording

`screenshot` works on simulators and phones. `startRecording({ maxSeconds })` writes a movie to the session artifacts (an mp4 on a simulator, a QuickTime `.mov` on a phone) and stops by itself after `maxSeconds` (default 600, at most 3600); always pair it with `stopRecording()`, which returns `{ savedPath, bytes, durationMs }`. One recording per device: a second `startRecording` throws until you stop. Releasing the lease also stops it. Recording does not show anything to the model; take a screenshot for that.

## Physical devices

Only when the person asks to run on their own phone:

```ts
const phones = await ios.devices(); // { udid, name, paired, connected, leased }
const phone = await ios.acquireDevice({ udid: phones[0].udid }); // the person approves every time
await ios.install({ leaseId: phone.leaseId, path: '/abs/path/Build/Products/Debug-iphoneos/App.app' });
await ios.launch({ leaseId: phone.leaseId, bundleId: 'com.example.app' });
await ios.release({ leaseId: phone.leaseId });
```

- Unpaired phones are refused with `IOS_INVALID_ARGUMENT`. Idle disconnected tunnels are checked with a bounded device-info call. If a command reports an unreachable or locked phone, or missing Developer Mode, tell the person what to fix instead of retrying blindly.
- Phone accessibility/input require `ios.device.developmentTeam` in host config, an unlocked Developer Mode phone and a USB cable. First use builds and installs a signed XCUITest runner, with a longer startup deadline. It listens only on USB link-local IPv4 and requires a per-run token. Without signing, basic app and console calls remain available.
- `observe`, `tap`, `type`, `swipe`, `waitFor` and `settle` use that runner. Observation selects a foreground app launched by this lease, otherwise SpringBoard. Launch the target app through `ios.launch` first, do not assume an app opened by tapping its icon becomes the observed target. Focus a text field before typing.
- Phone home, lock and Siri are explicitly unavailable. Native volume APIs exist but their effect and rotation are unverified. An explicit swipe from the bottom edge upward can leave an app. `terminate` and `openUrl` remain simulator-only through this namespace.
- Phone `screenshot` uses `devicectl device capture` and needs no runner or signing. Phone recording captures the screen over USB the way QuickTime does, because `devicectl` screen recording is unsupported on the phones tried. It needs a USB cable, an unlocked trusted phone, and Camera access for Po: the first recording asks the person through a macOS Camera prompt. A denial or a missing phone comes back as `IOS_COMMAND_FAILED` with the reason; tell the person what to fix. Setup can take over ten seconds before frames arrive, and two phones with the same name cannot be told apart.
- A runner left from an older Po replies `Runner protocol mismatch.`: release the phone and acquire it again to rebuild the runner.
- Native and real injected-platform-shell trials verified phone install, automatic runner startup, launch, observation, tap, focused typing, secure-value exclusion, swipe and app console capture. The first built-layer run exposed buffered launch status. After the fix, the approved built-layer rerun passed the supported workflow, console capture and sample/runner cleanup with no remaining lease. Its keyboard-up swipe changed visible rows but did not establish content scrolling; stronger scrolling was verified separately in the platform-shell trial. Do not call partial support complete.
- Phone `logs` returns the stdout, stderr and NSLog lines of the app last launched under the lease, not the system log. It refuses `process` and `subsystem`. Lines survive an app crash and are dropped on the next launch or release.
- Release stops and uninstalls the temporary XCUITest runner before freeing the lease. Other apps you installed stay on the phone, uninstall them first if the person wants that. If runner cleanup fails, the lease stays held: report it and retry release after resolving the error.
- Holding a phone and a simulator at once means two leases: pass `leaseId` to every call.

## Mistakes to avoid

- `install` on a simulator takes a simulator build (`.app` from a `-sdk iphonesimulator` build). On a phone it takes a signed `-sdk iphoneos` `.app`. Neither takes an `.ipa`.
- `screenshot` already shows the image to the model; do not call `image()` on it.
- `IOS_LEASE_LOST` means the device was reclaimed (its server stopped). Acquire again; earlier installs are gone.
- Do not ask the person to open Simulator or boot devices by hand; the pool boots, shuts down and cleans devices itself.
