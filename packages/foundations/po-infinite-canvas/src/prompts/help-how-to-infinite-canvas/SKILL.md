---
name: help-how-to-infinite-canvas
description: 'Use @agimon-ai/po-infinite-canvas: Infinite canvas boards that connect artifacts, stories, and frames with labeled edges'
---

# Use InfiniteCanvas

Read the package [README](../../../README.md) for its installation, file format, and behavior.

## Guidance

- Boards are `*.canvas.json` files in the workspace or the session artifact folder (`artifact:<path>`).
- `canvas.directory` in `config.yaml` sets where the Infinite canvas section's New button creates boards: a workspace-relative folder or `artifact:<folder>`, default `artifact:canvas`. The repository value wins over the personal one.
- The Artifacts rail's Infinite canvas section lists session artifact boards and up to 50 workspace boards found by the `.canvas.json` suffix.
- Nodes store references (workspace-relative paths, `artifact:<path>`, `@space:<id>/<path>`), never embedded media bytes.
- `canvas.exportImage` renders boards to PNG through Po Desktop's Electron, or else the `po/page-capture` service the dev layer's po-style-system binds over its story Chrome. With neither it answers 503.
