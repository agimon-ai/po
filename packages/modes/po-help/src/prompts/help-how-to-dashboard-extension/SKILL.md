---
name: help-how-to-dashboard-extension
description: Add plugin sections to Home and Workspace pages with dashboard-tiles on web and native. Choose host or workspace scope, supply tile presentation and navigation, and migrate legacy home-apps cards.
---

# Extend Home and Workspace pages

Use `dashboard-tiles` fills for plugin sections on Home (`/`) and Workspace
(`/workspace/<workspaceId>`). This is a shared web and native contract, not a session activity
slot. For phone build setup and platform restrictions, load
[help-how-to-native-extension](../help-how-to-native-extension/SKILL.md).

## Choose the owning scope

- **Home:** put the fill under `src/extensions/(frontend)/fill/`. Home reads host fills only,
  regardless of the focused session or workspace. Host tiles default to `surfaces: ['home']`.
- **One workspace:** put it under `src/extensions/workspaces/(frontend)/fill/`. It belongs to
  that workspace's composition, not `workspaces/sessions/`. The Workspace page passes its
  explicit `workspaceId`; do not infer it from the focused session.
- **A host tile on Workspace pages too:** set `data.surfaces: ['home', 'workspace']`.
  For Workspace pages only, use `['workspace']`. This filters host tiles; workspace-owned
  tiles stay with their workspace and never become host Home tiles through `surfaces`.

A Workspace page merges eligible host tiles with that workspace's own tiles. The same
`(pluginId, id)` at workspace scope replaces its host tile there. Other workspaces' and
session-scoped fills are not included. Tiles sort by `order`, then plugin id, then fill id.

## Contribute a body, not a card shell

For example, `src/extensions/(frontend)/fill/Overview.dashboard-tiles.web.tsx`:

```tsx
import { defineFill } from '@agimon-ai/po-core/web';

import { OverviewBody } from './_components/OverviewBody';

export default defineFill({
  slot: 'dashboard-tiles',
  id: 'overview',
  order: 10,
  data: { version: 1, title: 'Overview', size: 'wide', surfaces: ['home', 'workspace'] },
  component: OverviewBody,
});
```

Ship the matching `.native.tsx` fill with `defineFill` from `@agimon-ai/po-core/native`,
the same identity and presentation, and a native body. Use existing components and design
tokens; write deterministic stories and obtain approval before implementing visual changes.
The host draws the frame, title, optional icon and navigation affordance. The body supplies
content only, including its own loading, empty and failure states.

Presentation requires `data.version: 1` and a non-empty `title`. Optional `size` is `small`
(the default), `wide`, `tall` or `large`; these are host layout hints, not pixel dimensions.
Optional `column: 'main' | 'side'` places web tiles in independent 2:1 desktop columns;
phone layouts use a natural-height stack, and native preserves fill order rather than columns.
`icon` uses the component/object contract, not an icon-name string. A malformed presentation
or missing body is rejected with an install diagnostic.

For a host-rendered navigation action, set `data.open: { kind: 'page', id: '<page-fill-id>' }`
or `{ kind: 'settings', id: '<section-id>' }` and provide the matching destination. Use slot
props such as `openPage`, `openSettings` and `openWorkspace` for body actions rather than
hardcoding host routes. When the body has a labeled navigation action, omit `data.open` to
avoid duplicating that action in the host header. A `page` fill is the full destination,
not a dashboard section. `EmptyState` at `page` or `panel` size fills its parent; use
`style={{ flex: 0, flexBasis: 'auto' }}` when embedding it in a content-sized tile.

## Keep data ownership explicit

These surfaces have no active session. Use host or workspace backend capabilities matching
the fill's owner, not a session channel borrowed from whichever conversation is focused.
For workspace metadata, load `help-how-to-config`: resolve the explicit workspace id through
the backend's injected `po/workspace-registry`, validate the fields your plugin consumes,
and use that workspace's injected services. The browser does not parse `.po/workspaces.yaml`,
and the registry is not a cross-workspace service locator.

## Legacy cards and verification

`home-apps` remains compatibility for full Home cards; use `dashboard-tiles` for new sections.
Publishing any new host Home tile suppresses all legacy Home cards from that plugin, so
migrate its cards together. `data.column` controls web placement, not tile size.
The `home` data slot is separate: it feeds Home's Today timeline, not tile bodies. Only a
`decision` entity is also listed under Waiting on you.

Run the package's lint, typecheck, build and tests. Verify Home and two distinct Workspace
pages, including a switch of focused session, to catch scope leakage. Render web and native
stories, and report source checks, rendered appearance and runtime verification separately.
Do not claim rendered or device behavior from source checks alone.
