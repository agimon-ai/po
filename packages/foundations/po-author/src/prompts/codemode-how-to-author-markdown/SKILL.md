---
name: codemode-how-to-author-markdown
description: 'Review and edit a Markdown or Mermaid canvas (.md, .mmd, .mermaid) through webmcp: comments, line highlights and fenced text replacements.'
---

# Author a Markdown canvas

Load `codemode-how-to-author` first for the open, describe, call order and catalog-token rules. Markdown renders for reading; Mermaid files (`.mmd`, `.mermaid`) are edited as text and previewed as the diagram they draw. Files ending in `.slides.md` are slides, not Markdown.

## Tools

- `author_add_comment({ body, quote? })`: a local review comment, held with the document until the person sends it. Quote the exact source text you mean.
- `author_add_highlight({ startLine, endLine })`: highlight a 1-based source line range; `endLine` must not be before `startLine`.
- `author_describe_grid`, `author_resolve_grid_cell` and `author_apply_region`: the fenced editing path below.

## Grid and region changes

Changes go through a resolved region, never through raw coordinates:

1. `author_describe_grid({})` returns the A1-H8 grid for the visible tab with its `geometryToken`, `revision` and `sourceSha256`. It fails with `STALE_GRID` when the grid is not visible on this document.
2. `author_resolve_grid_cell({ cell, geometryToken, instruction })` turns one cell into a region and returns its `regionId`, anchor and quote.
3. `author_apply_region({ regionId, expectedRevision, expectedSourceSha256, replacement })` replaces the region's exact source text range, not the rendered text.

Pass the revision and digest you were given, not values you computed. Apply several regions one at a time and use the `revision` returned by each success for the next call; overlapping text regions are refused with `AMBIGUOUS_REGION`. On `STALE_DOCUMENT` or `STALE_REGION`, describe and resolve again. On `SAVE_IN_PROGRESS`, wait for the save to finish.

Images and diagrams inside the Markdown can be opened as their own canvas for image feedback.

## Native clients

During Autonomous Voice a native client may show its own A1-H8 grid. Its `author_describe_grid` returns `feedbackOnly: true`: copy `generation` to `expectedGeneration` and `sourceSha256` to `expectedSourceSha256` for `author_resolve_grid_cell` and `author_add_grid_note`. Only the add-note call takes the person's verbatim `instruction`. Never edit, crop or save from native grid coordinates, and never infer a server revision from the client generation. On `STALE_GRID`, describe again; reopen if the source changed.
