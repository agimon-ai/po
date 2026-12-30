# Po Native

Po's experimental iOS and Android client, built with Expo and React Native. It connects to paired Po computers and hosted accounts, shares the dashboard's session stores, and mounts native plugin interfaces from each host's verified composition. Dependency versions are maintained in [`package.json`](package.json), not in this guide.

The app is named **Po**. Its iOS bundle ID is `ai.po.app`; Android remains `ai.agimon.po`. Builds use the local Expo/Xcode/Gradle scripts, not EAS.

## Build from installed packages

Use Node 24 and pnpm. Install this package, Expo, the matching React Native dependencies and config plugins listed in this package's manifest. Set your app's entry to a file importing @agimon-ai/po-native. Set expo.autolinking.nativeModulesDir in package.json to ./node_modules/@agimon-ai/po-native/modules. Use the following in app.config.ts:

    import { createNativeConfig } from '@agimon-ai/po-native/config';
    export default createNativeConfig({
      name: 'Sample', bundleIdentifier: 'org.example.sample', androidPackage: 'org.example.sample',
      appGroup: 'group.org.example.sample', scheme: 'sample',
      identityIssuer: 'https://cloud.example', apnsEnvironment: 'development',
    });

All options are optional. The widget ID follows the iOS bundle ID. For production APNs supply an explicit HTTPS issuer. Configure the identity server and push credentials to match your app.

In metro.config.cjs export require('@agimon-ai/po-native/metro')(__dirname); in babel.config.cjs export require('@agimon-ai/po-native/babel'). Run pnpm exec po-native build in your app to export both platforms to dist/shell. The same command accepts start, native:prebuild, ios, android, ios:setup, ios:adhoc, android:adhoc and ios:testflight. Release artifacts stay in the calling app. No command uploads them.

Packing this package from source requires macOS with Xcode, Go and make to build and verify both Tailcat slices from the pinned revision. Consumers get those files and the prebuilt rich document assets in the package.

## Trust and connection

Set up Po on the computer first with [Install and launch](https://github.com/agimon-ai/po/blob/main/README.md#install-and-launch).

On the computer, open **Remote access** and choose **Turn on and show the code**. Scan its QR or paste the pairing URL on the phone, then approve on the computer. Pairing requires enrolled phone biometrics. In the first-run checklist, look for **This phone can reach Po on your computer.** If a code expires or is replaced, show a fresh code on the computer and scan again. The phone pins the host's bundle signer and uses separate P-256 identity and biometric step-up keys. Keys and host records are stored in host-specific SecureStore namespaces with `WHEN_UNLOCKED_THIS_DEVICE_ONLY`; legacy records migrate from the earlier single-host keys.

Reconnect uses the identity key and accepts a fresh tunnel key only after the pinned signer attests it over the phone's nonce. Gated actions require biometric step-up. These are software keys decrypted into JavaScript memory for signing, not Secure Enclave or StrongBox keys.

Each host has its own sealed session, protocol, and HTTP channels, runtime, and composition cache. The selected phone pairing ID is not the remote federation host ID. See [host linking and account operations](https://github.com/agimon-ai/po/blob/main/packages/clients/po-native/docs/host-link-bridge.md) and the [security guide](https://github.com/agimon-ai/po/blob/main/docs/security.md#remote-access).

**Forget on this phone is local and works offline.** It clears that computer's pairing keys, summaries, plugins, and runtime. Revoke-only metadata remains for a later pairing with the same pinned computer; it does not retain reconnect credentials or revoke the fresh pairing. Forget does not remove account membership or unlink peers. Account removal and device revocation are separate actions with separate confirmation requirements.

## Native plugins are trusted code

The app checks a composition's signed manifest against the pinned signer with the `native` profile, requires the advertised revision, and verifies each module's hash before evaluation. Reusing a known revision with different bytes is refused. The cache is host-scoped and bounded to 64 modules; builds with the native bundle store use it, with the Expo cache as a migration fallback.

Modules are CommonJS evaluated with `new Function`. `require` resolves only the frozen `NATIVE_HOST_MODULE_IDS` map. That is a compatibility boundary, **not a sandbox**: verified code has the app's JavaScript privileges. A failed module is omitted with a warning, not executed unverified.

Shared native views live in `@agimon-ai/po-native-dashboard`; components and providers live in `@agimon-ai/po-native-components`. Register Unistyles themes before importing the component library. Runtime code must not import stories.

## Local development and checks

For local builds, use Node.js 24 or newer. iOS needs macOS with Xcode and Ruby; run `ios:setup` to install the local CocoaPods version. Android needs the Android SDK and JDK 17.

From the repository root:

```sh
pnpm install
pnpm nx run-many -t lint typecheck build test -p @agimon-ai/po-native --parallel=2
pnpm nx run @agimon-ai/po-native:prebuild
pnpm --filter @agimon-ai/po-native ios:setup
pnpm nx run @agimon-ai/po-native:ios
# Android needs JDK 17; on macOS:
JAVA_HOME=$(/usr/libexec/java_home -v 17) pnpm nx run @agimon-ai/po-native:android
```

`build` generates the signed proof fixture, then runs Expo export into `dist/shell`. `ios` and `android` are local Release builds. `ios:setup` installs CocoaPods under `.build/gems`, without changing system gems or shell configuration. Generated native projects are gitignored; signing changes belong in [`po-expo-signing`](https://github.com/agimon-ai/po/blob/main/packages/expo/po-expo-signing/README.md), not hand-edited `ios/` or `android/` files.

Node tests do not cover Hermes evaluation, native crypto signatures, biometric invalidation, camera scanning, push delivery, or device rendering. Colocated stories use the workspace style-system tooling.

## Signed local builds

```sh
pnpm nx run @agimon-ai/po-native:ios:adhoc
pnpm nx run @agimon-ai/po-native:android:adhoc
```

The build script validates required inputs before replacing earlier final artifacts. It uses argument-array commands, redacts signing secrets in logs, and does not upload anything.

| Input                                 | Use                                                                            |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| `APPLE_TEAM_ID`                       | Required iOS signing team                                                      |
| `PO_NATIVE_IOS_PROFILE`               | Required installed profile for `ai.po.app`                                     |
| `PO_NATIVE_IOS_WIDGET_PROFILE`        | Required installed profile for `ai.po.app.ExpoWidgetsTarget`                   |
| `PO_NATIVE_IOS_CODE_SIGN_IDENTITY`    | Optional signing certificate name; TestFlight defaults to `Apple Distribution` |
| `PO_NATIVE_ANDROID_KEYSTORE`          | Required Android keystore path                                                 |
| `PO_NATIVE_ANDROID_KEYSTORE_PASSWORD` | Required keystore password                                                     |
| `PO_NATIVE_ANDROID_KEY_ALIAS`         | Required key alias                                                             |
| `PO_NATIVE_ANDROID_KEY_PASSWORD`      | Required key password                                                          |
| `JAVA_HOME`                           | JDK 17; macOS scripts can resolve it through `java_home`                       |

iOS archives and exports with manual signing (`release-testing` for ad hoc). Both iOS profiles must include the `group.ai.po.app` App Group. Android runs `assembleRelease`. Secrets come from the environment or keychain, not generated project files. Outputs are `.build/adhoc/po-native.ipa` or `po-native.apk`, with `SHA256SUMS`. Private per-step logs are under `.build/adhoc/logs/`; work files are under `.build/adhoc/work/`. A failed build preserves the previous final artifact.

### TestFlight export

Install App Store Connect distribution profiles for `ai.po.app` and `ai.po.app.ExpoWidgetsTarget`, with the `group.ai.po.app` App Group on both and Push Notifications on `ai.po.app`. Install the matching Apple Distribution certificate/private key. Run `ios:setup`, then set:

```sh
export APPLE_TEAM_ID="YOUR_TEAM_ID"
export PO_NATIVE_IOS_PROFILE="YOUR_APP_STORE_CONNECT_PROFILE"
export PO_NATIVE_IOS_WIDGET_PROFILE="YOUR_WIDGET_APP_STORE_CONNECT_PROFILE"
export PO_NATIVE_IOS_CODE_SIGN_IDENTITY="Apple Distribution"
export PO_NATIVE_IOS_BUILD_NUMBER="42"
export PO_NATIVE_IDENTITY_ISSUER="https://your-identity-home.example"
pnpm nx run @agimon-ai/po-native:ios:testflight
```

Choose the actual HTTPS identity-home origin, not the example. Production builds require it. The command supplies production APNs and rejects an explicitly configured sandbox environment. Build numbers must increase for submissions and satisfy `CFBundleVersion` (for example `42` or `1.2.3`; first component 1-9999, others 0-99). The marketing version comes from `app.config.ts`.

Before export the script checks the archive's bundle ID, build number and signed production APNs entitlement. It also verifies the embedded extension's signature and bundle ID and the App Group entitlement on both targets. It uses `app-store-connect` export with manual signing. It does not create credentials, alter the Apple portal, upload, or submit. Output is `.build/testflight/po-native.ipa` with `SHA256SUMS`; archive/dSYMs and private logs remain under that directory's `work/` and `logs/` trees. Existing ad hoc outputs stay separate.

## Push and cross-host grants

Native push validates the installed iOS app ID and provisioning environment. App Store/TestFlight installs without an embedded profile use the native release type to select production APNs. Android uses FCM. See [server credentials](https://github.com/agimon-ai/po/blob/main/packages/foundations/po-notification/README.md#native-push-server-credentials). Earlier `ai.agimon.po` iOS installs are a different identity and must be rebuilt and paired as the company app.

After pairing and granting notification permission, inspect the trusted device's enrollment on the host without printing or sharing its token. Production enrollment is not proof of APNs delivery; verify delivery on the signed installed app.

Cross-host grants are explicit, time-limited, non-redelegable consent. Phone-side renewal does not by itself prove that a host received the renewed envelope or resumed a job.

## License

FSL-1.1-MIT
