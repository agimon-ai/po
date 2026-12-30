---
name: codemode-how-to-author-xlsx
description: 'Review and edit an Excel workbook canvas (.xlsx) through webmcp: resolve a cell on the grid, then apply a fenced cell replacement. Not available on the edge host.'
---

# Author an XLSX canvas

Load `codemode-how-to-author` first for the open, describe, call order and catalog-token rules. An XLSX canvas shows the workbook's cell text; each editable cell is a fragment.

## Tools

`author_describe_grid`, `author_resolve_grid_cell` and `author_apply_region`. Workbooks have no comment or highlight tools; give review feedback as a region instruction.

## Grid and region changes

Changes go through a resolved region, never through raw coordinates:

1. `author_describe_grid({})` returns the A1-H8 grid for the visible tab with its `geometryToken`, `revision` and `sourceSha256`. It fails with `STALE_GRID` when the grid is not visible on this document.
2. `author_resolve_grid_cell({ cell, geometryToken, instruction })` turns one cell into a region and returns its `regionId`, anchor and quote.
3. `author_apply_region({ regionId, expectedRevision, expectedSourceSha256, replacement })` replaces the resolved cell's text.

- Formula cells and cells with mixed rich-text runs are read-only; `UNSUPPORTED_REGION` means the cell cannot change here.
- A replacement may not start with `=`. Formula input is refused.
- Saving checks the edited document first; a rejected check reports its issues as the error. Fix the value, do not retry it unchanged.
- Apply several cells one at a time and use the `revision` returned by each success for the next call. On `STALE_DOCUMENT` or `STALE_REGION`, describe and resolve again.

## Limits

- On the edge host, XLSX files are refused when read or edited. Say so, and offer CSV instead.
- Encrypted, signed or macro-enabled workbooks, and archives over the size limits, are refused. Do not try to work around it.

## Native clients

During Autonomous Voice a native client may show its own A1-H8 grid. Its `author_describe_grid` returns `feedbackOnly: true`: copy `generation` to `expectedGeneration` and `sourceSha256` to `expectedSourceSha256` for `author_resolve_grid_cell` and `author_add_grid_note`. Only the add-note call takes the person's verbatim `instruction`. Never edit, crop or save from native grid coordinates, and never infer a server revision from the client generation. On `STALE_GRID`, describe again; reopen if the source changed.
