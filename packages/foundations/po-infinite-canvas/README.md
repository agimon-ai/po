# @agimon-ai/po-infinite-canvas

Infinite canvas boards (`*.canvas.json`) that connect artifacts, stories, frames, and notes with labeled directed edges.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

## Requirements

Requires Node.js 24 or newer. Optional Pi peer compatibility is declared in [package.json](package.json). As a Po foundation package, it is loaded automatically by the Po host composition.

## Boards and editing

Boards are `*.canvas.json` files in the workspace, in the session artifact folder (`artifact:<path>`), or in temporary session storage (`temporary:<path>`). Nodes reference artifacts, stories, and frames by path instead of embedding their bytes, and labeled directed edges (`link`, `flow`, `sequence`) connect them. Saves use SHA-256 optimistic concurrency so a board changed elsewhere is refused with a `409` conflict instead of being overwritten.

Comment threads live in the same file under `comments`, pinned to a card, an edge, or a board point. People start and resolve threads on the board, and the agent answers through `canvas.reply`. Removing a card or edge moves its threads to a board point instead of deleting them. Boards open in their own panel, so the Author tab stays hidden for them.

### Finding and starting boards

The Artifacts rail has an Infinite canvas section. "This session" lists `*.canvas.json` files in the session artifact folder; "Repository" lists workspace boards found by the `.canvas.json` suffix through the session files search (up to 50 matches). Selecting a board opens it in Author.

The section's New button creates an empty board and opens it. Its folder comes from `canvas.directory` in `config.yaml` (repository first, then personal): a workspace-relative folder such as `docs/canvas`, or `artifact:<folder>`. Without it, boards go to `artifact:canvas`. New boards are named `untitled-board.canvas.json`, `untitled-board-2.canvas.json`, and so on.

```yaml
canvas:
  directory: docs/canvas
```

## Code mode (`canvas` namespace)

The session server exposes the `canvas` code-mode namespace backed by `po/infinite-canvas`:

- `canvas.create`, `canvas.read`, `canvas.outline`: create a board, read its full document and SHA-256 hash, or inspect nodes, edges, sequences, and open comment threads without layout geometry.
- `canvas.addNodes`, `canvas.updateNode`, `canvas.removeNodes`: add, patch, or delete nodes (with automatic ID and grid placement when omitted).
- `canvas.connect`, `canvas.disconnect`: add or remove `link`, `flow`, and `sequence` edges.
- `canvas.preview`: resolve previews for up to 50 nodes.
- `canvas.reply`: reply to (and optionally resolve) a comment thread.
- `canvas.exportImage`: render a whole board, selected `nodeIds`, or a board-coordinate `area` to PNG (requires Po Desktop or the dev layer).

If a save rejects a stale hash, read the current board and reconcile your edits before retrying;
do not replace the board with the stale copy.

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

## Extension points

- **Server service (`po/infinite-canvas`):** Session-scoped service contract providing board read/create/SHA-guarded write, node previews through `po/author`, and change notifications (`infinite_canvas_changed`).
- **UI slot (`infinite-canvas.node-type`):** Session-scoped data slot on web and native (`poWeb` / `poNative`) that plugins fill to render custom card bodies for plugin node types or custom preview types.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
