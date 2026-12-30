---
name: help-how-to-native-extension
description: Add or change a Po package's phone UI (.native files, native templates) so it mirrors Po Home, passes the native build, and is approved and verified before it ships.
---

# Develop a native extension

Use this when a Po package needs UI in the Po phone app (`packages/clients/po-native`): a tool card, an activity group or fill, a tab, a channel, a settings section, or a phone layout. Read `docs/architecture.md#native` for native obligations and `docs/architecture.md#extensions` for folder routing when the Po repository is available.

## Start from Po Home

Every package with a web extension must ship a native one with the same functionality. Treat each `.web` file as a `.native` file still to write, except leader keys, whose actions must instead be reachable from a sheet or menu.

Every native surface mirrors a Po Home surface. Find the web component or story it corresponds to and the data it reads, and keep that data, copy, colour roles and surfaces. Change only what a phone needs: one column, 44 point targets, stacks, tabs and sheets instead of panes and popovers, and no keyboard hints or hover states. Where Po Home draws an outline-only card, do not add a fill.

Share state, not markup. Import DOM-free models from `@agimon-ai/po-web-dashboard/core` when the app does; inside a package's `.native` file follow the native host allowlist below.

Place phone UI by what it is:

- Something one session owns, such as activity, context or options: a bottom sheet or a pushed screen from that session, never a tab.
- An activity group's detail: a pushed stack screen that keeps the composer. A "Launch ..." action: a bottom sheet with the form.
- A whole phone layout: a native template (below).

## Wire the package

1. Add files under `src/extensions/**/(frontend)/<surface>/` with the `.native.ts` or `.native.tsx` suffix. The native target reads `tool/`, `tab/`, `slot/`, `fill/`, `channel/`, `activity-group/`, `setting/`, `lifecycle/` (`start.native` only), `template/` and `store/`. An unsuffixed file never reaches the phone.
2. Default-export one definer from `@agimon-ai/po-core/native` (`defineFill`, `defineToolRenderer`, `defineActivityGroup`, `defineNativeTemplate`, ...). Put shared components in a private `_lib` or `_components` folder.
3. Import only modules in the maintained `NATIVE_HOST_MODULES` allowlist (`packages/core/po-core/src/constants/nativeHost.ts`). The shell and build share this list; unsupported bare imports fail. Relative imports are bundled, so they may not reach the DOM or another package either.
4. Give the package `tsconfig.native.json` (no DOM lib) including `src/types/unistyles.native.d.ts`, `src/extensions/**/(frontend)/**/*.native.*` and `generated/native.ts`. Exclude `src/**/*.native.*` from `tsconfig.json`, `**/*.native.*` from `tsconfig.web.json`, and add `tsc --noEmit -p tsconfig.native.json` to `typecheck`. Copy `layers/agent/po-task` when unsure.
5. Add dev dependencies `@agimon-ai/po-native-components` (`workspace:*`), `react-native`, `react-native-unistyles` and `@babel/core`, at the versions po-task uses.
6. Build. po-build writes `generated/native.ts`, `dist/extensions/native.mjs`, the `./extensions/native` export and the `poNative` manifest block. Do not edit those by hand.

## Style it

- `StyleSheet.create((theme, rt) => ...)` in the same file as the components that use it, colours from `theme.colors`, fonts through `fontOf(theme.fontFamily.sans)`.
- Compute alpha mixes (`withAlpha`) in render with `useUnistyles()`, not inside `StyleSheet.create`.
- Use components from `@agimon-ai/po-native-components` before writing new ones. If an icon is missing, add it to the native set under the web library's name rather than drawing one inline.
- Running is yellow, failed is red, waiting for the person is rose. Rose never signals an error.

## Native templates

A phone layout is `template/<name>.native.ts`:

```ts
import { defineNativeTemplate } from '@agimon-ai/po-core/native';

export default defineNativeTemplate({
  label: 'Example',
  description: 'What this phone layout is for.',
  contractVersion: 2,
  screens: { sessions: ExampleSessions, session: ExampleSession },
});
```

Both screens are required. `sessions` receives the Po Home rail's workspaces, notices, `updateRequired` and the session actions (`NativeTemplateSessionsProps`). `session` receives the conversation, composer input and the person's asks, and may set the header title and right control with `setHeader` (`NativeTemplateSessionProps`). Reuse `SessionsScreen` and `SessionScreen` from `@agimon-ai/po-native-dashboard` before drawing your own. The app keeps pairing, navigation, tabs, the Activity stack and Home. `native.template` in `.po/config.yaml` selects a layout; otherwise the app's bundled Elegant is used, and Advanced stays bundled. A phone refuses a `contractVersion: 1` layout and uses its bundled templates. A screen that throws falls back to the bundled default, then to the built-in one.

## Home and Workspace tiles

For plugin sections on Home or `/workspace/<workspaceId>`, load
[help-how-to-dashboard-extension](../help-how-to-dashboard-extension/SKILL.md).
Use a body-only `fill/<Name>.dashboard-tiles.native.tsx` with a matching `.web.tsx` contribution.
The host owns the tile frame, heading, size and navigation affordance. Put presentation in
`data: { version: 1, title, size, open }`; do not draw another card shell inside the body.

`home-apps` is legacy compatibility for full Home cards, not the API for new tiles or workspace
sections. Its web `data.column` hint is ignored on native. A plugin publishing new Home tiles
suppresses that plugin's legacy Home cards; migrate all of its cards together.

## Design, approve, verify

1. Write a story first: `<Component>.native.stories.tsx` beside the component, tagged `style-system`, `mockup` and `native`, using the shared fixtures from `@agimon-ai/po-web-dashboard/testing` (`slotPropsFixture`, `defaultRailWorkspaces`, `railSession`).
2. Load `codemode-how-to-style-system` and render light and dark through the `design` namespace. The native preset pins dark, so a light story sets the theme with `UnistylesRuntime.setTheme('light')` after `setAdaptiveThemes(false)`.
3. Show the renders and wait for an explicit yes. Silence or your own review is not approval. Keep approved copies with the approval note in the repository's gitignored evidence folder.
4. Build to match the approved story. Put logic worth testing in a module without React Native imports and test it.
5. Run the package's lint, typecheck, test and build targets, then check the screen in a Release build on a simulator or device. Report source checks, rendered appearance and device behaviour separately, and say what you did not verify.

Never leave a diagnostic on screen. Release builds drop `console` output, so debug with a Debug build and Metro, then remove every probe before reporting.
