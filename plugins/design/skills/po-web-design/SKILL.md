---
name: po-web-design
description: Design or review Po web surfaces using shared components, semantic theme tokens, responsive layouts, accessible HTML and keyboard behavior, and code-mode rendered evidence.
relations:
  - kind: requires
    skill: po-design-principles
  - kind: references
    skill: design-workflow
---

# Web design guidelines

Read `po-design-principles` first. In the Po repository, consult `docs/architecture.md#design`, `packages/core/po-web-components/README.md`, the project's `style-system.config.yaml`, and nearby stories. Use `design-workflow` for target approval and implementation acceptance.

## Reuse the web system

Use `@agimon-ai/po-web-components` primitives and existing Po Home patterns before adding components. The shared primitives already wrap Radix behavior with Po's theme. Prefer semantic HTML and native browser controls when a shared component is unnecessary. Do not hand-build focus trapping, menus, or dialogs that existing primitives handle.

Load `codemode-how-to-style-system`, call `discover({ namespace: 'design' })`, then use targeted discovery in `exec`:

```ts
return await design.appComponents({ appPath: '<project>' });
```

Use `design.sharedComponents`, `design.cssClasses`, and `design.themes` for the needed primitives and tokens. Follow catalog cursors. A missing story is not proof that an export does not exist: inspect library exports before inventing a replacement. Inspect `mockup` tags before treating a story as implemented.

## Layout, colour, and type

- Use semantic Tailwind classes such as `bg-po-panel` and `text-po-magenta`. Read current theme tokens rather than copying raw colours. Use the configured spacing and type scales, not arbitrary values.
- Follow the existing rail, panel, and content hierarchy. Keep one clear primary action. Do not add ornamental cards, gradients, or motion to fill empty space.
- Use IBM Plex Sans for UI and JetBrains Mono for literal content. Use the documented role scale, sentence case, and meaningful secondary ink. Necessary information is not tiny or faint.
- Design for narrow and wide viewports, zoom, long labels, and overflowing content. Reuse host layout and navigation rather than embedding duplicate headers, tabs, or back controls.
- Keep essential actions reachable without hover. Respect reduced-motion preferences and do not animate work merely to imply progress.

## Accessibility and state

- Use buttons for actions and links for navigation. Label inputs, associate descriptions and errors, and expose expanded, selected, busy, and disabled states.
- Preserve keyboard operation, visible focus, logical tab order, and focus return after closing overlays. Test Escape and arrow-key behavior where the shared primitive supports them.
- Maintain WCAG AA contrast in light and dark themes. Status has a text or icon cue as well as colour. Icon-only actions need accessible names; a tooltip alone is insufficient.
- Design loading, empty, populated, error, permission-denied, and pending-action states. Keep recovery actions and data-loss warnings explicit. Avoid unexpected layout jumps and destructive defaults.

## Render and verify

Create deterministic colocated stories with stable identity, `style-system` and `mockup` tags, `Playground`, and meaningful state exports. Keep API hooks, stores, routing, and side effects outside presentation stories. Supply local theme/layout decorators when the renderer does not load global configuration.

Use `design.metadata` for exact exports and `design.componentVisual` for screenshots. Use `design.preview` when an interactive HTML preview is needed, then a browser to exercise it. Inspect actual images at the required viewports and themes. Edit source, never generated preview HTML.

Run `design.check` on the bounded target manifest and `design.verify` for saved reports. Static checks, browser interaction, screenshot review, and production runtime checks establish different things. Disclose unresolved dynamic styles or missing render tools. Do not silently install a new preview framework.

Ask for explicit target approval, preserve separate approved images, and compare implementation renders to those images as `design-workflow` requires. Test real API, permissions, router, keyboard, and loading/error behavior separately. No approved baseline means fidelity is `BLOCKED`, not an implied pass.
