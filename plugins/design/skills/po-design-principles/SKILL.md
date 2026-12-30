---
name: po-design-principles
description: Apply Po design principles, semantic colour roles, typography, and voice when designing or reviewing a Po surface. Use before platform-specific mobile or web guidance.
relations:
  - kind: references
    skill: po-web-design
  - kind: references
    skill: po-mobile-design
  - kind: references
    skill: design-workflow
  - kind: references
    skill: codemode-how-to-style-system
---

# Po design principles

Po gives people inner peace by working for them the way they like. The promise is: **Po handles it.** If a screen makes someone feel watched, rushed, or responsible for agent housekeeping, change the design.

## Principles

1. **Calm by default.** Quiet surfaces, one clear primary action, no gratuitous motion. Spend colour on meaning, not decoration.
2. **Handled, and visibly so.** Show what Po finished and what it is doing in plain words. A person can glance, see that things are fine, and leave.
3. **Your way, first-class.** Preferences belong on the main surface. Po adapts to the person.
4. **Ask gently.** Decisions can wait. Do not turn a gentle ask into an alarm.
5. **Explicit over magic.** Say what is loaded, why, and at what cost. Do not hide material state to make a screen look calm.
6. **Reuse before inventing.** Discover existing components and semantic tokens first. Shared additions belong in the shared library, not a local parallel system.

## Colour and hierarchy

Pick the role before the token. Use the active theme, never copied palette values.

- Jade (`selected`, `green`): Po's work, the one primary action, selection, success, and focus.
- Rose (`magenta`, `tint-magenta`, `edge-magenta`): the person's preferences and gentle asks. Never urgency or failure.
- Red (`red`, `tint-red`, `edge-red`): actual failures and destructive actions only.
- Blue, cyan, teal, violet: neutral information, links, and categories.
- Yellow and orange: caution, not failure.
- Semantic surface and text tokens: the rest of the interface. Preserve the existing rail, panel, and background hierarchy.

Use one filled jade primary action per view. Other actions are secondary, outline, or ghost. Do not rely on colour alone to convey state. Text must meet WCAG AA contrast in every shipped theme.

## Empty states

- Every empty surface uses the shared `EmptyState` card (web and native components): an icon, a title, guidance on why it is empty and what fills it, and an action only when the person can really take the next step.
- Pick the size by place: `page` for a whole screen, `panel` for a dock or tab (the default), `compact` for a rail line, activity section or list row. Use `surface="plain"` inside an existing card and `as="li"` inside a list.
- The empty state's action is the view's one filled primary; demote duplicate header create buttons while the surface is empty. Agent-owned surfaces (tasks, plan, browsers, goal) show guidance only, never a fake action.
- Empty is calm: no rose. `tone="error"` is for real load failures only; it tints just the icon red and offers a retry when one exists.

## Problem states

The same problem looks and reads the same on web and phone. Reuse `EmptyState`, `LoadingState` and native `InfoStrip`; do not invent an error component.

| Situation                | Look                                             | Copy and action                                                                                   |
| ------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Loading                  | `LoadingState`                                   | Say what is loading.                                                                              |
| Empty                    | Neutral `EmptyState`, matching icon              | Why it is empty; create or browse only when possible.                                             |
| Folder                   | Neutral, folder icon                             | "This is a folder", what it holds, **Show files**.                                                |
| Missing                  | Neutral, file icon                               | "File not found". Never claim it was deleted.                                                     |
| Offline                  | Neutral, monitor icon                            | Name the computer when known; keep cached content; **Try again** or reconnect only when it works. |
| Permission or read-only  | Neutral, lock icon                               | Name the real limit; sign in or request access only when possible.                                |
| Unsupported or too large | Neutral, file icon                               | Why it cannot be previewed; **Download** when possible.                                           |
| Load or save failed      | `EmptyState tone="error"`: red icon, normal text | Outcome first ("Couldn't load this file"), then **Try again**, busy while it runs. Keep drafts.   |
| Partial or stale         | Keep the content, add a local note               | What worked and what did not; retry only the failed part.                                         |
| Invalid input            | Field validation                                 | The fix beside the field; keep what was typed.                                                    |

- Only a real failure is red. Missing, folder, offline, permission and unsupported are calm.
- Classify a failure from its status or a code the server sends, never by matching English error text. Never show a raw error message to the person.
- A failed first load never looks empty: check the failure before showing the empty state.
- Recoverable problems stay in the screen with their action; do not use a blocking alert for them.
- A refused path must not reveal whether it exists.
- Retry is "Try again".

## Row actions

- **One overflow menu, not a row of buttons.** Group secondary actions for a list item, server, resource, or settings row behind one three-dot button. Use this pattern for section-level actions too, such as refresh, discover, and add. Keep at most one primary action visible when it is essential to the current task; do not hide form submission or confirmation controls in a menu.
- Use the shared dropdown/popover menu on web and the existing bottom-sheet action pattern on native. Keep the trigger visible without hover, give it an accessible name that identifies its scope (such as "Catalog actions" or "Actions for GitHub"), and preserve keyboard navigation and focus return.
- Keep status outside the menu: a person should see connection, authorization, progress, or failure without opening it. Pair status icons with accessible text, and do not imply authorization from connection status alone.
- Offer actions appropriate to the current state. Preserve permission and busy-state guards; moving an action into a menu must not bypass validation or confirmation.
- Separate destructive actions from routine actions, use explicit labels, and retain confirmation where data or access could be lost. A menu is not a reason to combine distinct operations such as unauthorizing and removing a server.

## Type and voice

- IBM Plex Sans for UI text. JetBrains Mono only for literal code, paths, keys, identifiers, and terminal output.
- Hierarchy comes from the existing size scale, weight, and ink. Do not add a decorative font or arbitrary text sizes.
- Sentence-case headings. Readable information is at least 12px in the web scale; tiny sizes are for nonessential marks, not instructions. Respect native text scaling on mobile.
- Meaningful secondary text uses `dim`, not `faint`. Neutral static names are not coloured like links.
- Lead with the outcome, then the detail: "Po finished three tasks overnight".
- Ask without pressure: "One thing would like your eye, whenever you are ready".
- Errors say what failed and what Po will do or needs next. Name preferences in the person's own words.
- Never use em-dashes in copy.

## Apply and verify

Load `po-mobile-design` or `po-web-design` for the platform, `design-workflow` for stories and approval, and `codemode-how-to-style-system` for tooling. Discover the `design` namespace and call it through `exec`, not shell commands in Po. Missing tooling must be disclosed, not silently installed.

In the Po repository, `docs/architecture.md#design` and `#type` define the design obligations and type roles. Consult them, the relevant component library, and its maintained theme/token source before changing tokens. The terminal palette is not covered by this web/native guidance.

A source check is not a rendered review. A render is not approval or runtime proof. Report each separately.
