# @agimon-ai/po-read

Snapshot-bound hashline `read` tool for Po.

Part of the [Po distribution](https://www.npmjs.com/package/@agimon-ai/po).

Writable text reads attach an exact file tag and
a stable three-letter anchor to every returned line. Non-writable files retain Pi's native output,
which avoids spending model context on anchors that cannot be edited. The full hashline protocol
remains available to the model, while Po's renderer hides the protocol tags and anchors from
people and preserves syntax highlighting. Image reads retain Pi's native attachment behavior.

> **Alpha:** tool and protocol contracts may change between releases.

`po init` seeds Read in `default.packages` in `~/.po/presets.yaml`.

## Requirements

- Node.js 24 or newer

## Tool protocol

A writable text result starts with one file header, followed by tagged lines:

```text
@file src/example.ts#A1b2C3d4
1#abc|const value = 1;
```

The eight-character file tag is the base64url SHA-256 prefix of the exact file bytes. The
three-letter line anchor is a whitespace-insensitive FNV-1a64 tag. Large reads retain Pi's output
limits and include an offset hint when more lines are available.

Files over 8 MiB are refused before decoding or preparing edits, including reads with a small
`limit`. Use runner log tools for logs. Factories require an injected `FileSystem` or getter;
execution functions take a `FileSystem` after the abort signal.

## Verify

Use `read` on a small writable text file. Expect a model-facing `@file` header and a three-letter anchor on each returned line.

## Attribution

The hashline protocol and FNV anchor approach are adapted from
[Phi's writetool](https://github.com/pulseaiclub/phi/tree/main/internal/tools/writetool), licensed
under MIT by pulseaiclub. Po uses an exact-byte SHA-256 file tag as an intentional compatibility
boundary.

## Public API

```ts
import { ReadParamsSchema, createHeadlessReadTool } from '@agimon-ai/po-read';
import type { ReadParams } from '@agimon-ai/po-read';
```

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

Maintained by [Agimon](https://agimon.ai/about).

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
