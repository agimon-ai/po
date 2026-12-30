# Proof: Po Framework, Po Brain, and Outback 3D

[Back to Proof Library](index.md)

- **Tested revision:** `c1d968253`
- **Capabilities:** `po-brain`, `po-scaffold`, `po-review`, `layers/ui/po-template-3d`

## Prerequisites

- Repository checkout with `packages/modes/po-help`, `packages/foundations/po-scaffold`, `packages/foundations/po-review`, and `layers/ui/po-template-3d`.

## Reproduction steps

1. Inspect the live capability graph in any session via `brain.graph()` and `brain.services()`.
2. Preview a scaffold template without writing files via `scaffold.list()` and `scaffold.preview(...)`.
3. Inspect human-language operation review rules via `review.rules()`.
4. Inspect `layers/ui/po-template-3d/package.json` to verify how the WebGL2 3D workspace layer plugs into Po's UI slots.

## Expected vs observed output

- **Expected:** Po Brain returns the connected graph read-only; `po-scaffold` previews templates non-destructively; `po-review` lists active rules; `po-template-3d` composes cleanly as an optional UI layer.
- **Observed (static code verification):** All four packages are distinct workspace modules with current licenses listed in `docs/reference/packages.md`.

## Negative failure case

- `scaffold.create()` refuses to overwrite existing files, preventing accidental clobbering of user code.

## Known limitations

- `layers/ui/po-template-3d` is **web-only** (WebGL2) and is not rendered on `po-native` iOS or Android clients.
