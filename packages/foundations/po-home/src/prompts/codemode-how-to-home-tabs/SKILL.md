---
name: codemode-how-to-home-tabs
description: 'Add tabs to Home and keep their widgets up to date through the homeTabs namespace. Use when the person asks to see something on Home, or to add, change or remove a Home tab.'
---

# Use homeTabs in code mode

Home starts with Today, which is built in. `homeTabs` adds tabs after it and fills them with widgets on web and phone. Call `discover({ namespace: 'homeTabs' })` for exact types.

```ts
await homeTabs.addTab({ id: 'launch', title: 'Launch' });
return await homeTabs.putWidget({
  tabId: 'launch',
  id: 'readiness',
  title: 'Launch readiness',
  column: 'side',
  content: { type: 'progress', label: '9 of 12 done', percent: 75 },
});
```

## Rules

- Call `list()` first. Another assistant may already keep the tab or widget you need.
- Update a widget by calling `putWidget` with the same id. It replaces the title and content, and keeps its place.
- Adding tabs and filling widgets never asks the person. Removing a tab they asked for waits for their approval.
- Leave `requestedBy` alone when the person asked for the tab. Set it to `assistant` only for a tab that was your idea.
- Arrange widgets for the person. Put the main thing in `main` and short facts in `side`. Do not ask them to arrange Home.
- Po shows who filled a widget and when, so do not repeat that in the content.
- To keep a widget fresh, schedule the update with the `calendar` namespace.

## Mistakes to avoid

- Writing secrets or private message text into a widget. Everything here stays on Home until it is replaced.
- Sending HTML, Markdown or links. Widgets hold plain data and Po draws them.
- Retrying `removeTab` while approval is pending. If the tab's title or widgets change first, the approval no longer applies and you must ask again.
