# Po native components

Shared React Native components for the Po app and native plugins. Use them instead of rebuilding buttons, forms, lists, sheets, dialogs, transcript items, or file views in each plugin. They share Po's semantic palette with the web library while using native controls, accessibility roles, touch targets, and platform icons.

## Use

Register the native Unistyles themes from `@agimon-ai/po-theme` before importing this package. Mount `PoNativeProvider` once inside the app's `SafeAreaProvider`; it supplies the gesture root and bottom-sheet host.

```tsx
import { Button, PoNativeProvider } from '@agimon-ai/po-native-components';

<PoNativeProvider>
  <Button variant="primary" onPress={save}>
    Save
  </Button>
</PoNativeProvider>;
```

Discover actual exports and props in [`src/exports/index.ts`](https://github.com/agimon-ai/po/blob/main/packages/core/po-native-components/src/exports/index.ts) and colocated component stories. Web props are not automatically native contracts: for example, there is no DOM `asChild`, and sheets use native bottom-sheet behavior.

Plugins import this package through the native host-module allowlist. That shared API is additive: do not remove or rename existing exports or props.

## Build and stories

`tsdown` emits unbundled ESM with bare dependencies external, so Metro uses the app's single React, Unistyles, and native-library instances. The build applies the Unistyles Babel rewrite before publication.

Component stories are titled `Native/Components/<Name>`. Preview them through the repository's style-system tooling and preserve their identities through implementation. The story-only theme setup in `src/unistyles.ts` is not exported.

React Native Web previews do not verify SF Symbols, haptics, ripples, native sheets, or device accessibility behavior. Verify those on the target platform.

## Verify

Run `pnpm test` from this package. Expect the controlled-sheet test to find the close action
inside detached portal content.
