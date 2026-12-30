---
name: codemode-how-to-author-pptx
description: 'Review and edit a PowerPoint deck canvas (.pptx) through webmcp: resolve a slide element on the grid, then apply a fenced text replacement. Not available on the edge host.'
---

# Author a PPTX canvas

Load `codemode-how-to-author` first for the open, describe, call order and catalog-token rules. A PPTX canvas shows each slide's text elements; each editable element is a fragment.

## Tools

`author_describe_grid`, `author_resolve_grid_cell` and `author_apply_region`. Decks have no comment or highlight tools; give review feedback as a region instruction.

## Grid and region changes

Changes go through a resolved region, never through raw coordinates:

1. `author_describe_grid({})` returns the A1-H8 grid for the visible tab with its `geometryToken`, `revision` and `sourceSha256`. It fails with `STALE_GRID` when the grid is not visible on this document.
2. `author_resolve_grid_cell({ cell, geometryToken, instruction })` turns one cell into a region and returns its `regionId`, anchor and quote.
3. `author_apply_region({ regionId, expectedRevision, expectedSourceSha256, replacement })` replaces the whole text of the resolved slide element.

- Only text elements are fragments; layout, images and read-only elements are not editable, and `UNSUPPORTED_REGION` means the element cannot change here.
- Saving checks the edited document first; a rejected check reports its issues as the error. Fix the replacement, do not retry it unchanged.
- Apply several regions one at a time and use the `revision` returned by each success for the next call. On `STALE_DOCUMENT` or `STALE_REGION`, describe and resolve again.

## Limits

- On the edge host, PPTX files are refused when read or edited. Say so, and offer Markdown slides (`.slides.md`) instead.
- Encrypted, signed or macro-enabled decks, and archives over the size limits, are refused. Do not try to work around it.

## Native clients

During Autonomous Voice a native client may show its own A1-H8 grid. Its `author_describe_grid` returns `feedbackOnly: true`: copy `generation` to `expectedGeneration` and `sourceSha256` to `expectedSourceSha256` for `author_resolve_grid_cell` and `author_add_grid_note`. Only the add-note call takes the person's verbatim `instruction`. Never edit, crop or save from native grid coordinates, and never infer a server revision from the client generation. On `STALE_GRID`, describe again; reopen if the source changed.
