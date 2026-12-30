# @agimon-ai/po-spreadsheet

Opening an `.xlsx` file in Author shows it as a workbook canvas backed by GridCraft, a spreadsheet engine compiled to WASM (`@agimon-ai/gridcraft-wasm`) and run on the Po server. People edit cells and formulas in place, select cells, whole columns or rows (drag, shift-click, shift+arrows), resize columns and rows by dragging header edges, copy and paste tab-separated text, insert and delete rows and columns, add sheets and undo (Cmd/Ctrl+Z); Author's Region and Comment tools mark cells for feedback. On the phone the same canvas edits one cell at a time through a cell field, with the row, column, sheet, undo and consent actions. Agents get the same edits as Author canvas tools, fenced by the workbook revision, and as the `spreadsheet` code-mode namespace without a canvas open; both go through the session's one workbook API. Protected sheets are read-only for both. A workbook the built-in XLSX reader refuses still opens in the canvas.

Every change to a workspace file saves to it, only while the file still has the SHA-256 Po last read or wrote, through the same root-bound replace Author's own saves use. A workbook holding parts the engine may simplify (charts, comments, macros and anything else outside a plain workbook) asks once, in the canvas, before its first write. Artifacts stay read-only, as in Author: their edits live in the open canvas and leave through **Download copy**. CSV stays with Author's built-in view.

## Use it

The `spreadsheet` layer is on in the `copilot` preset. Add `spreadsheet` to another preset's layers to turn it on there; refresh the session selection after changing the preset.

The package ships three skills, indexed in [llms.txt](llms.txt):

- [codemode-how-to-author-spreadsheet](src/prompts/codemode-how-to-author-spreadsheet/SKILL.md): read and fence edits to an open Excel workbook canvas through webmcp.
- [codemode-how-to-spreadsheet](src/prompts/codemode-how-to-spreadsheet/SKILL.md): read and edit `.xlsx` workbooks through the `spreadsheet` code-mode namespace.
- [help-how-to-spreadsheet](src/prompts/help-how-to-spreadsheet/SKILL.md): Help-mode troubleshooting for the GridCraft engine, timeouts, save conflicts, consent, and protected sheets.

The engine is built from the `po-wasm` crate in the GridCraft fork and published by its `po-wasm-v*` tag. Its licenses and notices ship inside that package.

## Limits

- GridCraft runs in one worker thread per session, behind a 25 MiB file cap. A call over 10 seconds, a WASM trap or a crash stops the worker; open workbooks are dropped and reopen from disk, so unsaved artifact or unconfirmed edits are lost. Linear memory is capped at 1 GiB at link time. Before GridCraft sees a file, Po checks the ZIP with Author's limits (4,096 parts, 100 MiB expanded, ratio 100 per part, every part inflated against its declared size) and refuses unsafe part names, encryption and ZIP64.
- A workbook stays open in memory, at most four per session; an artifact's or an unconfirmed workbook's unsaved edits leave with it when it is closed or evicted.
- Hidden rows and columns show at a minimum size rather than collapsing. Fill handles, cut, merged cells and styles beyond bold are not drawn.
- Resize and Region/Comment are web only. On Cloudflare the canvas requires the `PO_SPREADSHEETS` binding, which runs the engine in a separate Durable Object.

## Development

```bash
pnpm exec nx run-many -t lint typecheck build test -p @agimon-ai/po-spreadsheet
```

## License

Functional Source License 1.1, MIT Future License (FSL-1.1-MIT): free for any purpose except a Competing Use; each version converts to MIT two years after release. See [LICENSE](LICENSE).
