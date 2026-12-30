---
name: po-mobile-design
description: Design or review Po mobile screens with Po Home parity, native components and tokens, accessible touch interactions, native navigation, and separate story and device evidence.
relations:
  - kind: requires
    skill: po-design-principles
  - kind: references
    skill: design-workflow
---

# Mobile design guidelines

Read `po-design-principles` first. In the Po repository, consult `docs/architecture.md#native`, the native component library README, and the nearest native screen before editing. Use `design-workflow` for target approval and implementation acceptance.

## Follow Po Home, adapt to the phone

The phone is Po Home on a smaller screen, not a second product. Name the web surface being mirrored and inspect its actual data and action contract. Preserve capabilities, copy, colour roles, and surface hierarchy. Do not draw controls for actions the host cannot perform. Report gaps explicitly.

- Use one column, full-width rows, and touch targets at least 44 points across. No hover-only actions or keyboard shortcut hints. A keyboard-only action still needs a reachable phone equivalent.
- Preserve outlined versus filled cards from the web reference. Do not add white cards or decorative fills to a rail surface.
- Share DOM-free state and models, not web markup. Use `@agimon-ai/po-native-components`; never import Po Home views into native code.
- Respect host ownership: the app owns pairing, trust, connection, tabs, headers, and navigation. A template replaces screens, not those responsibilities.

## Navigation and interaction

- Native stacks own back navigation and swipe back. Do not add a second back button inside a screen.
- Use bottom sheets for menus and details. Per-session Activity, Context, and options are sheets or pushed screens, not new app tabs. Gentle asks stay inline.
- Clear safe-area insets, the floating tab bar, and the keyboard. Keep the composer and focused input reachable when the keyboard opens. Use existing inset and tab-bar clearance helpers.
- Use accessible labels, roles, state announcements, logical focus order, and text scaling. Test long labels and large text without clipping controls.
- Icons use the shared native names, SF Symbols on iOS and Material glyphs on Android. Do not introduce a separate icon vocabulary.
- Light haptics only for primary, danger, and success button presses. Selection ticks only for tabs, segmented controls, and menu selections.

## Native styling

Use shared Unistyles theme tokens with `StyleSheet.create((theme, rt) => ...)`. Colours come from `theme.colors`; fonts use `fontOf(theme.fontFamily.sans | mono)`. Match the reference's `rail` or `bg` surface. Running is yellow, failed is red, waiting for the person is rose, and quiet is dim, from the same status model as Po Home.

Unistyles web stories can supply CSS variables inside stylesheets. Compute alpha mixes in the component with `useUnistyles()`, following existing primitives, rather than parsing those variables inside `StyleSheet.create`.

## Stories and evidence

1. Reuse shared deterministic fixtures from `@agimon-ai/po-web-dashboard/testing` where applicable. App design stories use `Native/Design/<Screen>` and the existing `PhoneFrame`; extension stories sit beside their component as `<Component>.native.stories.tsx`. Keep `style-system`, `mockup`, and `native` tags.
2. Load `codemode-how-to-style-system` and discover the `design` namespace. In `exec`, inspect `design.metadata` for exact exports, then render with `design.componentVisual({ componentName, appPath, storyName })`. Inspect the returned image, do not infer appearance from source.
3. Render explicit light and dark exports. A project's fixed colour scheme overrides a requested scheme; use the existing theme wrapper such as `PhoneFrame scheme="light"`. Check loading, empty, error, long content, large text, and keyboard-sensitive states.
4. Obtain explicit human approval and freeze separate baseline PNGs as `design-workflow` requires. Generated concept images are not baselines.
5. Verify real navigation, sheets, permissions, keyboard, safe areas, and interactions on a device or simulator in a Release build. Browser-rendered native stories do not prove native runtime behavior. If a target platform was not exercised, report it as unverified.
