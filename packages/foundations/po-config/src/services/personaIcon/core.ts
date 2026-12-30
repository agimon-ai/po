import { PROFILE_ICON_MAX_DATA_URL_LENGTH, type ProfileIconMimeType } from '@agimon-ai/po-core/profileIdentity';
import { Schema } from 'effect';

import type { ConfigPath } from '../../types/configPath';

/**
 * Pure half of persona icon loading: confinement and image sniffing.
 */
const PARENT_DIRECTORY = '..';

/**
 * Magic-byte signatures, checked instead of trusting the filename.
 *
 * `image/svg+xml` is absent on purpose: an SVG rendered same-origin executes
 * script, and the author of this path is whoever wrote the persona. Do not add
 * it to match the cockpit's broader media catalog.
 */
const SIGNATURES: readonly { readonly mime: ProfileIconMimeType; readonly test: (bytes: Uint8Array) => boolean }[] = [
  {
    mime: 'image/png',
    test: (b) => b.length > 8 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, i) => b[i] === byte),
  },
  { mime: 'image/jpeg', test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  { mime: 'image/gif', test: (b) => b.length > 6 && String.fromCharCode(...b.subarray(0, 4)) === 'GIF8' },
  {
    mime: 'image/webp',
    test: (b) =>
      b.length > 12 &&
      String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' &&
      String.fromCharCode(...b.subarray(8, 12)) === 'WEBP',
  },
];

/** True when `realIconPath` lies inside `realPersonaPath` (both already canonical). */
export function isInsidePersona(path: ConfigPath, realPersonaPath: string, realIconPath: string): boolean {
  const relative = path.relative(realPersonaPath, realIconPath);
  return !(
    relative === PARENT_DIRECTORY ||
    relative.startsWith(`${PARENT_DIRECTORY}${path.sep}`) ||
    path.isAbsolute(relative)
  );
}

/** A bounded `data:` URL for an allowed image, or undefined. */
export function iconDataUrl(bytes: Uint8Array): string | undefined {
  const mime = SIGNATURES.find((signature) => signature.test(bytes))?.mime;
  if (!mime) return undefined;
  const dataUrl = `data:${mime};base64,${Schema.encodeSync(Schema.Uint8ArrayFromBase64)(bytes)}`;
  return dataUrl.length > PROFILE_ICON_MAX_DATA_URL_LENGTH ? undefined : dataUrl;
}
