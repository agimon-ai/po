---
name: codemode-how-to-infinite-canvas
description: Build and edit *.canvas.json boards through the canvas namespace in exec. Use for page maps, video storyboards, and boards that relate artifacts, UI stories, frames and notes with labeled edges.
pinned: true
---

# Use the canvas namespace

Read the base `how-to-codemode` guide first. `canvas` is a global in every `exec` script; call `discover({ namespace: 'canvas' })` for exact signatures.

## When to use it

- The person wants to see how pages, screens, files or video frames relate: a page map, a user flow, a storyboard.
- A `*.canvas.json` board already exists and should change. Edit it through `canvas`, not by rewriting the JSON with file tools, so ids, edges and the SHA fence stay valid.
- Not for embedding media. A board stores references; Author renders previews from the referenced files.

## Boards and paths

- Paths end in `.canvas.json`. Use a workspace-relative path for a board the team keeps in git, `artifact:<path>` for a scratch board in the session artifact folder, or `temporary:<path>` for a disposable board in the session temporary folder (such as a mind map created in Plan mode).
- When the person names no place, use the `canvas.directory` folder from `config.yaml` (default `artifact:canvas`). The New button in their Infinite canvas section creates boards there too.
- The person finds boards in the Infinite canvas section of the Artifacts rail: artifact and temporary boards under "This session", workspace boards under "Repository". Tell them the path you used so they can open it there.
- Node references are workspace-relative paths, `artifact:<path>`, or `@space:<id>/<path>`. Absolute paths, `..`, backslashes and URLs are refused.

## Node types

- `artifact`: any file, `ref.path` required.
- `frame`: a video or image frame, `ref.path` required, optional `ref.timeSeconds`.
- `story`: a UI story, `ref.projectPath` and `ref.storyPath` required, optional `ref.storyExport`. `ref.capture` (a rendered image path) is what previews show; without it the preview is unavailable. Render the story with `design.componentVisual`, then set `ref.capture` to the returned `artifacts[i].path` (`artifact:style-system-renders/<name>.png`). Do not copy the screenshot to a `temporary:` or absolute path: those are refused.
- `note`: free text in `text`, at most 4000 characters.
- Plugin types (lowercase, `[a-z][a-z0-9-]{0,31}`) are kept as they are; put their extra fields in `data` (at most 16 KiB).

## Edge kinds

- `link` (the default) and `flow`: navigation between pages or screens in a page map or user flow.
- `sequence`: ordered chains, such as the frames of a video storyboard. `outline` returns each chain in `sequences`.

## Order of work

1. `canvas.outline({ path })` before any edit. It is read-only and shows ids, types, labels, refs, edges and sequences without layout noise.
2. Change the board with `addNodes`, `updateNode`, `removeNodes`, `connect` and `disconnect`. Each call saves the file; batch nodes into one `addNodes` call rather than many.
3. `canvas.preview({ path, nodeIds })` (read-only, at most 50 ids) when you need to see what nodes show. A node that cannot be shown answers `{ kind: 'unavailable', reason }`; the rest still render.

```ts
const path = 'artifact:boards/checkout.canvas.json';
await canvas.create({ path, title: 'Checkout page map' });
const { ids } = await canvas.addNodes({
  path,
  nodes: [
    { type: 'artifact', label: 'Cart', ref: { path: 'docs/cart.md' } },
    { type: 'artifact', label: 'Payment', ref: { path: 'docs/payment.md' } },
  ],
});
await canvas.connect({ path, source: ids[0], target: ids[1], label: 'Pay', kind: 'flow' });
return canvas.outline({ path });
```

## Exporting a PNG

`canvas.exportImage({ path })` renders the board to PNG on the server; the board need not be open. Narrow it with `nodeIds` (their bounding box) or `area` (`{ x, y, width, height }` in board coordinates), never both. `padding` defaults to 40, `scale` to 1 (0.25 to 2, lowered automatically to fit 8192 px); `theme` takes a built-in theme name and defaults to the one matching the light or dark scheme the person sees. Pass `outputPath: 'artifact:<path>.png'` or `outputPath: 'temporary:<path>.png'` to save it (409 if it exists, unless `overwrite: true`); workspace paths are refused.

- Return the result to `image()` to look at it: `image(await canvas.exportImage({ path }))`. `images` is omitted over 4 MiB; save and read the file instead.
- Cards show their label, type, text and captured or referenced images; `@space:` images and videos show a placeholder, listed in `warnings`.
- 503 means no renderer: it needs Po Desktop or the dev layer (po-style-system). Say so rather than retrying.

## Review an HTML card

The web card fits a sandboxed viewport, not the full scrolling page. Use the default 1280 × 720 for desktop or set `ref.previewViewport` (integer dimensions from 1 to 8192). For a phone review, save a 390 × 844 viewport screenshot alongside the HTML in session artifacts, then attach it by path:

```ts
const path = 'artifact:canvas/phone.canvas.json';
await canvas.create({ path, title: 'Phone review' });
const { ids } = await canvas.addNodes({
  path,
  nodes: [
    {
      type: 'artifact',
      ref: {
        path: 'artifact:checkout.html',
        previewViewport: { width: 390, height: 844 },
        capture: 'artifact:checkout-phone.png',
      },
    },
  ],
});
const result = await canvas.exportImage({ path, nodeIds: ids, outputPath: 'artifact:phone-review.png' });
console.log(result.warnings);
if (result.images) image(result);
```

Inspect the PNG for all four corners. Export never runs the HTML: it labels a saved capture or shows a placeholder and warns by node ID. Use PNG, JPEG, GIF or WebP (8 MiB each, 32 MiB total, up to 50 images). For current content, open the board in a browser, inspect the live card at two zoom levels and compare screenshots against the source viewport. Check for truncation and refresh `ref.capture` after source or viewport changes. A saved capture is not evidence of live layout.

## Comment threads

The person leaves comments directly on the board: pinned to a card, a connector, or an empty spot. Each thread is saved in the file with a status: `open`, `asked` (they pressed Ask Po), `replied`, or `resolved`.

- `outline` lists every unresolved thread in `comments`, with its anchor and messages. Check it when the person asks you about the board.
- Do what an `asked` thread asks with the usual edit methods, then answer with `canvas.reply({ path, threadId, body })`. Say what you changed in one or two sentences.
- Pass `resolve: true` only when the person asked you to close it, or the thread needs no further look. Otherwise leave resolving to them.
- You cannot start, edit or delete threads. Threads belong to the person.
- Removing a card or connector keeps its threads: they move to that spot on the board and name what they hung on in `anchor.detachedFrom`.

## Concurrency

- Every save is fenced by the board's SHA-256. Without `expectedSha256`, an edit may rebase once over independent changes. A concurrent change to the same property or a removed target returns 409.
- Pass `expectedSha256` (from `read` or `outline`) when your edit depends on what you read. A board that moved on then fails with 409; read it again and decide, do not retry blindly.
- `create` fails with 409 when the file exists; use `outline` and edit it instead.

## Mistakes to avoid

- Positions are optional: `addNodes` places nodes without one on a grid to the right of the board. Do not invent coordinates unless the layout matters.
- `removeNodes` also removes every edge touching those nodes; you do not need to disconnect first.
- `updateNode` replaces the fields you pass. Pass `null` to remove `label`, `ref`, `text`, `data` or `size`.
- Do not put file contents, base64 media or long transcripts in `text` or `data`. Reference the file.
- Do not use `sequence` edges for navigation, or `link` edges for frame order.
