# Po native dashboard

Shared React Native session views for the Po app and native templates: session lists, transcript, composer, activity panels, and session sheets.

Use the package root for views and `@agimon-ai/po-native-dashboard/slotProps` for plugin-slot integration without importing the native views. The maintained exports are in [`src/exports`](https://github.com/agimon-ai/po/blob/main/packages/core/po-native-dashboard/src/exports). Mount the component library's `PoNativeProvider` at the app root before rendering sheets.

The shell supplies session state, navigation, transport, and action callbacks. These shared views do not create a second connection or own host authentication. Keep feature-specific policies in their feature packages.

Live `SessionTranscript` groupers and `showsWork` callbacks can use optional `NativeTranscriptContext` to read ordered response scopes and active streaming state. Static transcripts still pass only their entries.

```sh
pnpm nx run-many -t lint typecheck build test -p @agimon-ai/po-native-dashboard
```

## Verify

Run `pnpm test` from this package. Expect the slot tests to confirm that a host-owned MCP App
slot keeps its original session.
