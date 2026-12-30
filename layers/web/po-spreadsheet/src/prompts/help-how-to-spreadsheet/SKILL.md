---
name: help-how-to-spreadsheet
description: 'Diagnose and maintain the spreadsheet layer in Help mode: the GridCraft engine package, engine timeouts, save conflicts, consent and protected sheets.'
---

# Maintain the spreadsheet layer

`@agimon-ai/po-spreadsheet` opens `.xlsx` files in Author as a GridCraft workbook canvas on web and phone, and offers the `spreadsheet` code-mode namespace. The package README is the source of truth for its limits.

## How it fits together

- The session root builds one workbook API per session. The canvas route (`/plugins/spreadsheet/workbook*`) and the namespace both call it, so they share open workbooks, one edit queue per workbook and one save fence.
- GridCraft runs in one worker thread per session (`services/spreadsheetEngine`). Workbooks live inside that worker; at most four stay open.
- Workspace edits save through Po's root-bound replace, only while the file still has the SHA-256 Po last read or wrote. Artifacts never save; Download copy exports them.

## Diagnose

- **Engine fails to load (`Cannot find package '@agimon-ai/gridcraft-wasm'`)**: the engine is the `@agimon-ai/gridcraft-wasm` dependency, built from the `po-wasm` crate in the GridCraft fork and published by its `po-wasm-v*` tag. Reinstall the layer so its dependency comes back; a version bump is a fork release, then a pin change here.
- **`TIMEOUT` or `ENGINE_STOPPED` (503)**: a call ran past 10 seconds, trapped, or the worker died. The engine restarted and every open workbook reopens from disk on the next request; saved edits are safe, unsaved artifact or unconfirmed edits are gone. A workbook that times out on open is usually huge or formula-heavy; do not raise the deadline to hide it.
- **`STALE_DOCUMENT` (409)**: either the canvas read an older revision, or the file changed on disk. Po never overwrites the disk change; it reopens the file. Two writers (for example Author's built-in Source edits and the canvas) cause this by design.
- **Stuck on "Not saved yet"**: the workbook has parts outside a plain workbook (`file.lossyParts`). Only the person can choose Save to the file in the canvas; the namespace and canvas tools cannot agree for them.
- **`PROTECTED_SHEET`**: the sheet carries `sheetProtection` in the file. It stays read-only for people and agents; there is no override.
- **Canvas does not appear**: the session preset must include the layer, then refresh the session selection after changing the preset. Check that `po sync` ran after a build, then explicitly reload the selected package.

## Change safely

- Run `pnpm --filter @agimon-ai/po-spreadsheet test`; the tests load the real engine from the dependency.
- Keep native code in `*.native.tsx` and shared logic DOM-free; the native build refuses imports the phone shell does not provide.
- Edits to Author's canvas contract (`authorCanvasType`, `authorPreview`) must be mirrored in `src/types/authorCanvas.ts`, because plugins never import each other.
