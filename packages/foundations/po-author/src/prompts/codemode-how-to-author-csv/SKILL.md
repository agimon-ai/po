---
name: codemode-how-to-author-csv
description: 'Review and edit a CSV canvas (.csv) through webmcp: resolve a cell on the grid, then apply a fenced cell replacement.'
---

# Author a CSV canvas

Load `codemode-how-to-author` first for the open, describe, call order and catalog-token rules. A CSV canvas shows the table with its detected dialect (delimiter and quoting); each cell is an editable fragment.

## Tools

`author_describe_grid`, `author_resolve_grid_cell` and `author_apply_region`. CSV has no comment or highlight tools; give review feedback as a region instruction.

## Grid and region changes

Changes go through a resolved region, never through raw coordinates:

1. `author_describe_grid({})` returns the A1-H8 grid for the visible tab with its `geometryToken`, `revision` and `sourceSha256`. It fails with `STALE_GRID` when the grid is not visible on this document.
2. `author_resolve_grid_cell({ cell, geometryToken, instruction })` turns one cell into a region and returns its `regionId`, anchor and quote.
3. `author_apply_region({ regionId, expectedRevision, expectedSourceSha256, replacement })` replaces the resolved cell's value.

- Pass the plain cell value. The canvas quotes and escapes it for the file's dialect; do not add delimiters or quotes yourself.
- A value may not begin with a formula trigger (`=`, `+`, `-`, `@`), and a file that already holds one is refused when opened.
- Saving checks the edited document first; a rejected check reports its issues as the error. Fix the value, do not retry it unchanged.
- One region changes one cell. Apply several cells one at a time and use the `revision` returned by each success for the next call. On `STALE_DOCUMENT` or `STALE_REGION`, describe and resolve again.
- CSV works on every host, including the edge.

## Native clients

During Autonomous Voice a native client may show its own A1-H8 grid. Its `author_describe_grid` returns `feedbackOnly: true`: copy `generation` to `expectedGeneration` and `sourceSha256` to `expectedSourceSha256` for `author_resolve_grid_cell` and `author_add_grid_note`. Only the add-note call takes the person's verbatim `instruction`. Never edit, crop or save from native grid coordinates, and never infer a server revision from the client generation. On `STALE_GRID`, describe again; reopen if the source changed.
