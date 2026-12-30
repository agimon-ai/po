# @agimon-ai/po-web-components

Shared web components and theme tokens for Po Home and its web plugins.

The primitives are [shadcn/ui](https://ui.shadcn.com) components on [Radix](https://www.radix-ui.com)
(the unified `radix-ui` package), restyled with Tailwind utilities that name theme tokens only.
Because every colour is a token, a theme config recolours all of Po Home at runtime.

## Entry points

- `@agimon-ai/po-web-components`: React components and shared view helpers.
- `@agimon-ai/po-web-components/text`: DOM-free text, file, diff-review, ANSI, QR, hashline, and syntax-highlighting helpers.
- `@agimon-ai/po-web-components/markdownMediaSlot`: `markdownMediaReviewSlot` helper for markdown media review integration.
- `@agimon-ai/po-web-components/mcpAppHost`: sandboxed MCP App host frame, CSP, relay HTML, and OpenAI bootstrap helpers.
- `@agimon-ai/po-web-components/mcpWidget`: `McpApp`, `mountMcpApp`, `McpToolFrame`, `McpToolFields`, and `McpToolOutput` primitives for MCP App widgets.
- `@agimon-ai/po-web-components/styles.css`: theme tokens, base styles, and default bundled fonts.
- `@agimon-ai/po-web-components/mcp.css`: theme tokens without bundled fonts for self-contained MCP Apps.
- `@agimon-ai/po-web-components/themes/*.json`: complete theme examples, copied from `@agimon-ai/po-theme` at build.

## Using it from the Po Home host

```css
/* src/web/styles/app.css */
@import 'tailwindcss';
@import '@agimon-ai/po-web-components/styles.css';
```

```tsx
import { applyTheme, builtinTheme, readThemePreference } from '@agimon-ai/po-theme';
import { Button, Dialog, DialogContent, StatusBadge } from '@agimon-ai/po-web-components';

const fallback = builtinTheme('po-one-light')!;
const saved = readThemePreference(localStorage);
applyTheme((saved ? builtinTheme(saved) : undefined) ?? fallback, document.documentElement);
```

An unknown saved theme name falls back to the built-in Po Gumlight light theme in this example.

## Tones

Three vocabularies, because they answer different questions. A **chip tone** names a colour
(`blue`, `violet`, `teal`), a **status tone** names an outcome (`running`, `ok`, `error`, `info`,
`accent`, `neutral`), and a **line tone** names a role inside a body of text (`success`, `warning`,
`muted`). They live in `src/types/tone.ts`, and `STATUS_TO_CHIP`, `STATUS_TO_DOT`, `CHIP_TO_STATUS`,
and `LINE_TONE_TO_STATUS` translate between them.

Reach for a map rather than writing another `Record<Tone, string>`: a surface that spells its own
state-to-colour table is how the same status ends up yellow in one panel and orange in the next.
Every tone table in this package is checked against these unions at compile time, so a tone added to
one and not the others fails the build.

## Tool messages

A tool call's timeline item is a `message` renderer in the plugin that registers the tool, composed
from `MessageItem` (the frame, its outcome tone, and the expand state), `MessageItemHeader` (the
tool name, the summary, the status badge, and the toggle when the item is expandable),
`MessageItemBody`, `MessageItemStatus` (the `◐ running` / `✗ failed` / `✓ done` line, or the "N
more line(s)" hint that expands), and `MessageLines` (toned lines a pure view helper computed) with
`collapseLines` for the clip. Po Home's own fallback item is built from the same parts, which
is what keeps host and plugin items alike, and the shell carries the `tool-status` and
`tool-expand` test ids every card inherits.

## Files

`CodeEditor` is CodeMirror 6 on the po palette: line numbers, folding, undo, a search panel, and
a grammar chosen from the file's path. It arrives as its own chunk, and each grammar as another, so
a session that never opens a file downloads neither. Give it a height (it fills its container) and
read edits back through `onChange`; `onSelect` reports the current range with one-based line
numbers, which is what anchors a review comment to a line.

```tsx
<CodeEditor value={source} path="src/app.ts" onChange={setSource} className="h-full" />
```

`MediaPreview` shows a file the browser can render but not edit: an image, a video, or a PDF from a
URL a server is already serving, and a download link for everything else. `mediaKindOf(path)` is
the same classification on its own, for a caller deciding between the editor and the preview.

Neither converts a format. A `.docx` rendered as HTML is a different document, so it is offered as
a download rather than as something that looks editable.

## Review

`DiffView` draws hunks with a numbered gutter and a wash per row. With `onSelect` set, highlighting
text reports the lines it touches and clicking a line number reports that one line; either way the
selection names its side, so a note on a removed line points at the old file. `renderAfterRow`
places inline content, such as an open draft, under a row.

`ReviewCommentDraft` is the box a selection raises: the quoted snippet, its range, and a note.
`testIdPrefix` names its test ids (`<prefix>-draft`, `-body`, `-add`, `-cancel`).

`buildReviewPrompt(comments, heading?)` folds every note into one message, each headed by
`reviewCommentAnchor`: `path:12-14` on the new side, `path (removed lines 3-4)` on the old.

```tsx
<DiffView hunks={hunks} testId="review-diff" onSelect={setDraft} />
```

## Using it from frontend routes

A web plugin's client code belongs under `src/extensions/**/(frontend)`. It may import `react`, the `@tanstack` store packages,
`@agimon-ai/po-core/web`, and this package. Declare it as a `workspace:*` dependency and
import the same way the host does; the Po Home bundler dedupes it so one copy renders everywhere.
Do not import `radix-ui` or `class-variance-authority` directly from plugin code: the po-web
Po Lint rules route every primitive through this package so a theme change reaches all of them.

## Theme tokens

The palette a theme must supply: `bg`, `rail`, `panel`, `deep`, `border`, `border-soft`, `hi`,
`text`, `dim`, `faint`, `blue`, `green`, `yellow`, `red`, `magenta`, `violet`, `cyan`, `orange`,
`teal`, `selected`. The derived tokens (`tint-<accent>`, `edge-<accent>`, `font-mono`) are computed
from the palette with `color-mix()` unless the theme pins them; the shipped dark theme pins only the
rose tint and edge, where the mix lands muddy on its green-grey panel.

## Native theme

`@agimon-ai/po-theme` exports `NATIVE_THEMES` (`light` and `dark`),
`nativeTheme(config)` and `PoNativeTheme` without importing the web component root. Alongside colours,
spacing, fonts and the type ramp, the theme provides:

- `letterSpacing` in px per type step, including tight xl, 2xl and 3xl titles.
- `lineHeightRelaxed` in px per step, using a 1.625 multiplier.
- `borderRadius.DEFAULT` (4px) and `full` (9999), alongside the named radii.
- `fontWeight`: regular `400`, medium `500`, semibold `600`.
- `motion`: fade 140ms, pop 160ms, rise 160ms, slide 180ms, with easing `[0.16, 1, 0.3, 1]`.

`withAlpha(hex, percent)` returns `#rrggbbaa` for native opacity mixes, for example
`withAlpha('#98be65', 40)` returns `#98be6566`. It accepts three- or six-digit hex colours.
The same package exports `CHIP_TONES`, `DOT_TONES`, `STATUS_TONES` and their types.
Tracked uppercase and `shadow-2xl` are not ported: labels stay sentence case and native surfaces
supply their own shadows.

## Type

Po Gumlight declares three `@fontsource-variable` families (OFL): IBM Plex Sans (`font-sans`) for UI text and headings, JetBrains Mono (`font-mono`) for code, paths, keys, and terminal output, and `@fontsource-variable/source-serif-4` for serif surfaces and themes. `./styles.css` imports IBM Plex Sans and JetBrains Mono by default, and `font-display` remains an alias of the sans family. Hierarchy comes from size, weight, and ink; the role ladder is in [Architecture: Type](https://github.com/agimon-ai/po/blob/main/docs/architecture.md#type). `./mcp.css` carries the same tokens without the fonts: a Po-generated MCP app gets them inlined by its build, and a third-party app keeps its own.

Each token is published as `--po-<token>` on the root element and mapped to Tailwind as
`po-<token>` (`bg-po-panel`, `text-po-hi`, `border-po-edge-red`), and to shadcn's semantic
names (`bg-background`, `text-muted-foreground`, `border-input`).

## Writing a theme

Start with a complete shipped theme such as `@agimon-ai/po-web-components/themes/po-one-light.json`.
Copy it, choose a new `name` and `label`, and keep every palette token listed above.

`parseThemeConfig(json)` validates it (null on any problem, so a bad file never takes the page
down) and `applyTheme(theme, document.documentElement)` writes it. `themeFromPiTheme(piThemeJson)`
builds a web theme from a third-party Pi theme.

## Development

```bash
pnpm build      # tsdown: one entry per src/exports module, ESM and CJS, browser platform
pnpm test       # theme, bridge, and render smoke tests (react-dom/server, no DOM needed)
pnpm typecheck
```

The `po-web` Po Lint preset governs the layout: `src/types` (the theme contract), `src/lib`
(`cn`), `src/theme`, `src/icons`, `src/components` (one PascalCase component per file, props-driven,
no application state), and `src/exports` (pure re-exports, one file per subpath).
