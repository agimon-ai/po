# Private APIs used by po-ios-sim-helper

Status: **partial native backend implemented and exercised through native probes and the built Po layer.** Toolchain: Xcode 27.1 (27A9275), macOS 26.7.2 arm64, iOS 26.5. Verified paths include observation, point taps, US-layout ASCII typing, timed swipes and home. A lock event produced a captured lock screen; AX reflected it after about three seconds. Separate two-device trials checked A-only tap/text and B-only taps. Built-layer release/warm reuse, crash reclaim, binary-cache reuse and three immediate reinstall/launch cycles passed. Child borrowed-lease acceptance remains unverified. Arbitrary Unicode, landscape-interface touches and Siri/volume buttons remain unavailable. Install, launch, screenshots and logs use public `simctl`.

## Rules

- Clean room. Never read idb, FBSimulatorControl, AXe, WebDriverAgent or any other project's implementation source for these calls. Use runtime introspection of Apple's own frameworks, Apple's public headers and documentation, and disassembly of Apple's own binaries. The person explicitly authorized the latter during this investigation. That permission does not cover third-party source or binaries.
- Load frameworks by absolute path with `dlopen`, never link them. Reach classes with `NSClassFromString` and check every selector with `responds(to:)` before calling. Reach C functions with `dlsym`. Report missing classes, selectors and symbols as unavailable.
- Keep private calls in `Sources/PoIosSimHelper/PrivateApis.swift` and `Backends.swift`.
- Record shapes with their Xcode build and provenance. A selector's existence does not establish a block's ABI or a call's semantics. Verify those before invoking it.

## Recording procedure

Discovery requires Xcode, not a booted simulator. Live behavior checks require an explicitly approved Po-owned simulator in its own device set.

1. Build: `xcrun swift build -c release --package-path native/sim-helper`.
2. Send newline-delimited requests to the built helper's stdin:

   ```json
   {"v":1,"id":1,"op":"probe","developerDir":"/Applications/Xcode.app/Contents/Developer","params":{}}
   {"v":1,"id":2,"op":"introspect","developerDir":"/Applications/Xcode.app/Contents/Developer","params":{"filter":"Accessibility","limit":200}}
   {"v":1,"id":3,"op":"introspect","developerDir":"/Applications/Xcode.app/Contents/Developer","params":{"filter":"HID","limit":200}}
   ```

3. Resolve framework image symlinks before `objc_copyClassNamesForImage`. The unresolved bundle executable path loads successfully but enumerated no classes in this probe.
4. Inspect properties and protocols with Apple's Objective-C runtime when method encodings leave ownership or callback types unspecified. Use `otool -tV <resolved Apple binary>` for Apple implementation evidence. SimulatorKit here is arm64e, so `-arch arm64` produced no disassembly.
5. Record evidence separately from inferred argument meanings. Confirm observation, geometry, Unicode typing, tap, swipe and buttons on the sample app before advertising them. Secure field values must never be fetched.

## Framework images (Xcode 27A9275)

These paths loaded in the scratch probe:

| Framework                        | Bundle executable                                                                                                          |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| CoreSimulator                    | `/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator`                                               |
| SimulatorKit                     | `<developerDir>/../SharedFrameworks/SimulatorKit.framework/SimulatorKit`                                                   |
| AccessibilityPlatformTranslation | `/System/Library/PrivateFrameworks/AccessibilityPlatformTranslation.framework/Versions/A/AccessibilityPlatformTranslation` |

Class enumeration uses each resolved `Versions/A` image. AccessibilityPlatformTranslation needs the explicit versioned path: its unversioned shared-cache alias loads but does not resolve to the runtime's image name through filesystem symlink resolution. The former `<developerDir>/Library/PrivateFrameworks/SimulatorKit.framework/SimulatorKit` path does not exist on this Xcode.

## Recorded runtime shapes (Xcode 27A9275)

All entries below are runtime metadata, not successful device operations.

| Capability          | Class and selector                                                                                | Encoding or observation                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Context             | `SimServiceContext +sharedServiceContextForDeveloperDir:error:`                                   | `@32@0:8@16^@24`                                                                                           |
| Device set          | `SimServiceContext -deviceSetWithPath:error:`                                                     | `@32@0:8@16^@24`                                                                                           |
| Devices             | `SimDeviceSet -devicesByUDID`                                                                     | `@16@0:8`; device `UDID` is an NSUUID, so compare values' UUID strings rather than assuming string keys    |
| AX token            | `SimDevice -accessibilityPlatformTranslationToken`                                                | `@16@0:8`                                                                                                  |
| AX bridge           | `SimDevice -sendAccessibilityRequestAsync:completionQueue:completionHandler:`                     | `v40@0:8@16@24@?32`; block arguments and request representation remain unverified                          |
| Screen size         | `SimDeviceType -mainScreenSize`                                                                   | `{CGSize=dd}16@0:8`; units unverified                                                                      |
| Screen scale        | `SimDeviceType -mainScreenScale`                                                                  | `f16@0:8`; conversion to AX frames unverified                                                              |
| Translator delegate | `AXPTranslator -setBridgeTokenDelegate:`                                                          | `v24@0:8@16`; `bridgeTokenDelegate` property is weak (`W`), typed as `<AXPTranslationTokenDelegateHelper>` |
| Delegate tokens     | `AXPTranslator -setSupportsDelegateTokens:`                                                       | `v20@0:8B16`                                                                                               |
| AX enable           | `AXPTranslator -setAccessibilityEnabled:`                                                         | BOOL property                                                                                              |
| Frontmost app       | `AXPTranslator -frontmostApplicationWithDisplayId:bridgeDelegateToken:`                           | `@28@0:8I16@20`; display ID meaning unverified                                                             |
| Platform element    | `AXPTranslator -macPlatformElementFromTranslation:`                                               | `@24@0:8@16`                                                                                               |
| HID client          | `SimulatorKit.SimDeviceLegacyHIDClient -initWithDevice:error:`                                    | `@32@0:8@16^@24`                                                                                           |
| HID send            | `SimulatorKit.SimDeviceLegacyHIDClient -sendWithMessage:freeWhenDone:completionQueue:completion:` | Pointer to `IndigoHIDMessageStruct`, BOOL, queue, block; completion ABI and ownership require confirmation |

`AXPTranslationTokenDelegateHelper` has three required methods. `SimulatorKit.SimAccessibilityManager` implements all three:

- `accessibilityTranslationDelegateBridgeCallbackWithToken:` returns a block taking `AXPTranslatorRequest *` and returning `AXPTranslatorResponse *`.
- `accessibilityTranslationConvertPlatformFrameToSystem:withToken:` takes/returns CGRect.
- `accessibilityTranslationRootParentWithToken:` returns an object.

The helper must retain its delegate independently. These signatures do not establish the request's serialized form, response/error handling, display selection or root-parent behavior.

## Recorded Apple disassembly (Xcode 27A9275)

From `otool -tV` on Apple's resolved SimulatorKit image, not third-party source:

- `IndigoHIDMessageForButton` allocates `0xc0` bytes with `calloc`. It writes `0xa0` at `+0x18`, byte `1` at `+0x1c`, and `2` at `+0x20`, then sets the timestamp. Three 32-bit arguments are stored at `+0x30`, `+0x34` and `+0x38`.
- `IndigoHIDMessageForKeyboardArbitrary` uses the same allocation/header. It writes `0x2710` at `+0x30`, its first 32-bit argument at `+0x3c`, the result of `IndigoHIDGetKeyboardType()` at `+0x40`, its second argument at `+0x34`, and `0x64` at `+0x38`.

These allocation observations alone do not establish argument meanings. The following additional Apple-only evidence and live trials were used by the partial backend.

## Backend ABI evidence (Xcode 27A9275)

- SimulatorKit's AX bridge at offsets `0x2e4bc`, `0x2e774` and `0x2ebd8` passes the `AXPTranslatorRequest` object directly to `SimDevice`. Its completion receives one Objective-C response object. The native request/response round trip worked on the sample app. Completion boxes are retained by escaping blocks and read only after a successful semaphore wait.
- `IndigoHIDMessageForMouseNSEvent` has an Apple assertion signature containing `CGPoint *`, `CGPoint *`, `IndigoHIDTarget`, `NSEventType`, `NSSize` and `IndigoHIDEdge`. Target `50`, edge `0`, phases `1` (down), `6` (dragged) and `2` (up), with guest points and guest screen size, produced a tap and a timed swipe. Target `51` is for buttons, not screen touches.
- `IndigoHIDMessageForButton` has Apple assertion signature `(IndigoHIDButtonKeyCode, IndigoHIDButtonOp, IndigoHIDTarget)`. Its caller near `0x1870c` maps consumer usages to button code `1` (power/lock) and `0` (home), with operation `1`/`2` and display target `51`. Home changed the frontmost app in the live trial. Lock was confirmed from the simulator screenshot and a subsequent AX tree. No mappings are advertised for Siri or volume buttons.
- `IndigoHIDMessageForKeyboardArbitrary` takes a USB keyboard usage and operation `1`/`2`. Keyboard usages come from Apple's public `IOHIDUsageTables.h`. Modifier usage `225` is left shift. US-layout letters, shifted punctuation and return worked live. This is not a Unicode text channel; unsupported text is rejected as a whole before any key is sent.
- The HID completion is used as a one-error-object callback. `freeWhenDone` is true, so the client owns a successfully submitted allocation. The helper frees a message if dispatch fails before submission. A callback timeout exits the helper without acknowledging `forget`.
- With no macOS Simulator window, the frame-conversion delegate returns the guest frame unchanged. The sample app's AX screen was `402 x 874` points while `simctl` screenshots were `1206 x 2622` pixels.
- `IndigoHIDMessageForMouseNSEvent` divides the point by the passed size (`fdiv.2d` at `0xb2fc`), so touches are normalized ratios. After the sample app requested `landscapeRight` through `UIWindowScene.requestGeometryUpdate`, AX reported `874 x 402` and screenshots were `2622 x 1206`, on the same device whose portrait taps worked. Taps sent with the landscape point, and with both 90-degree portrait remappings, were acknowledged but neither changed the counter nor focused a full-width text field. A portrait control on the same device focused it. Taps and swipes on a landscape interface are therefore refused with `IOS_HELPER_UNAVAILABLE` and advertised as missing `landscapeTouch`. Rotating the simulated device itself was not tested.

## Verification limits

The scratch native-protocol check exercises counter changes after tap, exact ASCII text with autocorrection disabled, a changed visible-row list after swipe, serial swipe/forget ordering and the home transition. Unicode refusal is tested for all-or-nothing behavior, not Unicode support. Secure-role detection and secure-descendant suppression have pure Swift regressions. A live sample SecureField containing a known sentinel returned `SecureTextField` with no value, and the sentinel was absent from the observation. That proves output exclusion; non-reading of value/descendant getters is verified from source, not instrumented live.

The helper bounds tree depth, node count and traversal time, detects secure roles before value getters, and does not query secure descendants. `forget` runs in the serial input loop and clears device/token/HID mappings. Private Objective-C calls validate selector availability and method encodings on each invocation. C builder signatures have no runtime type metadata, so the recorded Apple disassembly and toolchain-specific live evidence remain necessary.

A fresh app was observed returning a zero AX frame `(0, 0, 0, 0)` immediately after reinstall/launch. Observation now waits within its existing ten-second readiness deadline for a nonzero frame, clearing per-attempt bridge failures. Non-finite, negative and oversized frames still fail validation. Raw input does not spend its dispatch budget waiting for readiness. Native and built-layer checks passed three immediate reinstall cycles; the built-layer test changed the old counter before each reinstall to distinguish stale content from fresh state.

A targeted Apple-only investigation found no confirmed Unicode-to-guest route:

- `IndigoHIDMessageForHIDArbitrary` has Apple assertion signature `(IndigoHIDTarget, uint32_t, uint32_t, IndigoHIDButtonOp)`. It stores four integer arguments in a fixed allocation, not text. The extended union's character buffer alone establishes no string constructor.
- `IndigoHIDMessageForKeyboardNSEvent` reads the event's key code and type, not its characters.
- The macOS SDK's IOKit export list includes `IOHIDEventCreateUnicodeEvent` and `IOHIDEventSystemClientDispatchEvent`, but installed public headers do not declare their signatures. No invocation was found in the inspected SimulatorKit disassembly. Unicode usage page `0x10` exists in Apple's public HID usage table, but guest receiver acceptance and supplementary-character handling are unverified. Never use a host-global event client without proven simulator UDID isolation.

These are bounded negative findings, not proof that no other Apple path exists. Arbitrary Unicode remains an open implementation blocker.

Public `IOHIDUsageTables.h` defines keyboard volume-up/down usages `0x80` and `0x81`. The existing keyboard builder has confirmed usage/operation arguments, so these are candidates for a future guest-specific trial, not verified simulator hardware-button mappings. No inspected Apple call connected consumer VoiceCommand `0xcf` to Siri. Neither candidate is advertised or dispatched by the current backend.

Do not remove missing-capability entries based only on symbol existence, or silently replace HID typing with AX value replacement or clipboard insertion. No third-party automation implementation was consulted.

## Physical-device runner (public XCUITest only)

`native/device-runner` uses Apple's public XCTest and Network APIs, not the private simulator backends above. `XCUIElementSnapshot` supplies the tree, `XCUICoordinate` supplies taps and velocity-based drags, and `XCUIApplication.typeText` synthesizes keyboard input. Raw element-type names come from Apple's public `XCUIElementTypes.h`. Secure fields are detected before fetching values or descendants. Source reuse is limited to PoIosCore protocol, validation and compaction.

Native-protocol trials on iPhone 15 Pro / iOS 26.6.2 / Xcode 27A9275 verified probe, a 393 x 852-point SpringBoard tree, Safari tap, swipe, and typing into a focused Safari address field without submitting. A fresh Safari snapshot had 41 elements; an earlier transient snapshot had only three. Typing while the runner still targeted SpringBoard correctly failed even with Safari's keyboard visible, so the host selects a tracked foreground app before input. `XCUIDevice.press(.home)` returned success without navigating in a screenshot trial; it is refused rather than advertised. A bottom-edge swipe returned to the home screen. Lock and Siri have no public mapping here. Volume APIs are present but their effects, rotation and arbitrary Unicode remain unverified.

The reachable transport was the phone's USB IPv4 link-local address, not the reported CoreDevice tunnel address. The runner now binds only that link-local address and authenticates each connection using a random per-run token. xcodebuild relays status through CR-separated xcresult Staging diagnostics on this toolchain. The native probe test host was uninstalled and absence verified. These native observations are not built-layer phone acceptance.
