---
name: codemode-how-to-author-slides
description: 'Review and edit a Markdown slide deck canvas (.slides.md) through webmcp: resolve a slide element on the grid, then apply a fenced text replacement.'
---

# Author a slides canvas

Load `codemode-how-to-author` first for the open, describe, call order and catalog-token rules. A `.slides.md` file is parsed into slides whose text elements are editable fragments.

## Tools

`author_describe_grid`, `author_resolve_grid_cell` and `author_apply_region`. Slides have no comment or highlight tools; give review feedback as a region instruction.

## Grid and region changes

Changes go through a resolved region, never through raw coordinates:

1. `author_describe_grid({})` returns the A1-H8 grid for the visible tab with its `geometryToken`, `revision` and `sourceSha256`. It fails with `STALE_GRID` when the grid is not visible on this document.
2. `author_resolve_grid_cell({ cell, geometryToken, instruction })` turns one cell into a region and returns its `regionId`, anchor and quote.
3. `author_apply_region({ regionId, expectedRevision, expectedSourceSha256, replacement })` replaces the whole text of the resolved slide element.

- Read-only fragments are refused with `UNSUPPORTED_REGION`.
- Every save is checked against the parsed deck first; a rejected check returns its issues as the error. Fix the replacement, do not retry it unchanged.
- Apply several regions one at a time and use the `revision` returned by each success for the next call. On `STALE_DOCUMENT` or `STALE_REGION`, describe and resolve again.
- Slide decks work on every host, including the edge, so prefer them over `.pptx` when you choose the format.

## Native clients

During Autonomous Voice a native client may show its own A1-H8 grid. Its `author_describe_grid` returns `feedbackOnly: true`: copy `generation` to `expectedGeneration` and `sourceSha256` to `expectedSourceSha256` for `author_resolve_grid_cell` and `author_add_grid_note`. Only the add-note call takes the person's verbatim `instruction`. Never edit, crop or save from native grid coordinates, and never infer a server revision from the client generation. On `STALE_GRID`, describe again; reopen if the source changed.
