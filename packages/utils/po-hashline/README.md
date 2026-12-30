# @agimon-ai/po-hashline

Shared snapshot-bound file tags and line anchors for Po tools.

This is a shared utility library, not a Pi extension. It has no `pi.extensions` entry, service contract,
or Pi peer dependency. Tool packages use the same protocol implementation without importing one
another.

Requires Node.js 24 or newer. This package declares no peer dependencies.

## Protocol

The root export contains pure string and edit operations:

```ts
import { formatFileHeader, formatTaggedLine, parseFileHeader, parseTaggedLine } from '@agimon-ai/po-hashline';

const header = formatFileHeader('src/example.ts', 'A1b2C3d4');
const line = formatTaggedLine('const value = 1;', 1);

parseFileHeader(header);
parseTaggedLine(line);
```

File headers use an eight-character base64url SHA-256 prefix of the exact file bytes. Tagged lines
use a three-letter, whitespace-insensitive FNV-1a64 anchor. Match rows start with `>> `, and context
rows start with three spaces.

The root also exports anchor parsing, newline normalization, and pure original-snapshot range
application.

## File adapters

Node-specific helpers are isolated at the `/files` subpath:

```ts
import {
  computeFileTag,
  decodeUtf8,
  displayPath,
  isWritableFile,
  resolveInputPath,
  resolveReadInputPath,
} from '@agimon-ai/po-hashline/files';
```

`decodeUtf8` rejects invalid UTF-8. `isWritableFile` gates anchors to content the
agent can edit. `resolveInputPath`, `resolveReadInputPath`, and `displayPath`
preserve Pi-compatible path behavior across the read, grep, and edit tools.

## Attribution

The hashline protocol and FNV anchor approach are adapted from
[Phi's writetool](https://github.com/pulseaiclub/phi/tree/main/internal/tools/writetool), licensed
under MIT by pulseaiclub. Po uses an exact-byte SHA-256 file tag as an intentional compatibility
boundary.

## Development

```bash
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

## Verify

Run `pnpm test` from this package. Expect the file adapter tests to produce matching tags
on Node and edge.

## License

FSL-1.1-MIT. See [LICENSE](LICENSE).
