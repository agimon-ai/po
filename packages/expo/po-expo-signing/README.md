# @agimon-ai/po-expo-signing

Public Expo config plugin for `@agimon-ai/po-native`. It applies local ad hoc release signing during `expo prebuild`, so the generated `ios/` and `android/` folders are never edited by hand. Signing inputs come only from environment variables, and no secret is written into the generated project.

## Usage

Requires Node.js 24+ and the `expo@58.0.22` peer.

Build the package (`pnpm nx run @agimon-ai/po-expo-signing:build`), then list it in the app config:

```js
// app.config.js
module.exports = {
  plugins: ['@agimon-ai/po-expo-signing'],
};
```

`app.plugin.js` loads `dist/index.cjs`. The package exports `withPoSigning` by name and as the default.

## Android

`withAndroidReleaseSigning` adds a generated block to `android/app/build.gradle`, before the top-level `dependencies` block. Gradle reads these variables at build time:

| Variable                              | Meaning                               |
| ------------------------------------- | ------------------------------------- |
| `PO_NATIVE_ANDROID_KEYSTORE`          | Absolute path to the release keystore |
| `PO_NATIVE_ANDROID_KEYSTORE_PASSWORD` | Keystore password                     |
| `PO_NATIVE_ANDROID_KEY_ALIAS`         | Key alias                             |
| `PO_NATIVE_ANDROID_KEY_PASSWORD`      | Key password                          |

When none is set, release keeps the template's debug signing. When all four are set, release uses them. A partial set fails the Gradle build. Only a Groovy `app/build.gradle` is supported.

## iOS

`withIosManualSigning` updates only the `Release` configuration of the application target and the `ExpoWidgetsTarget` app extension target. It reads these variables during prebuild:

| Variable                           | Meaning                                                                                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PO_NATIVE_IOS_PROFILE`            | Provisioning profile name for the main application target, written to `PROVISIONING_PROFILE_SPECIFIER` with `CODE_SIGN_STYLE=Manual`                                  |
| `PO_NATIVE_IOS_WIDGET_PROFILE`     | Provisioning profile name for `ExpoWidgetsTarget` (verified to be an app extension target), written to `PROVISIONING_PROFILE_SPECIFIER` with `CODE_SIGN_STYLE=Manual` |
| `PO_NATIVE_IOS_CODE_SIGN_IDENTITY` | Optional `CODE_SIGN_IDENTITY` applied alongside any supplied profile, for example `Apple Distribution`                                                                |

When a profile variable is unset, its target is left unchanged. For the iOS ad hoc build, supply both profile variables and `APPLE_TEAM_ID`, which `po-native`'s `scripts/buildAdHoc.mjs` passes to `xcodebuild` as the team.

## Checks

```sh
pnpm nx run-many -t lint typecheck build test -p @agimon-ai/po-expo-signing
```

Tests run the plugin on sample `build.gradle` and `project.pbxproj` strings in `tests/fixtures/`.

## Verify

Run `pnpm test` from this package. Expect the iOS fixtures to set manual signing only on
Release and to assign the widget its separate profile.

## License

FSL-1.1-MIT
