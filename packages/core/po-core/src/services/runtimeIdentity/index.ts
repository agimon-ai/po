import { sha256HexSync } from './sha256';

/** Stable SHA-256 digest for a canonically serialized runtime identity. */
export function sha256(value: string | Uint8Array): string {
  return sha256HexSync(typeof value === 'string' ? new TextEncoder().encode(value) : value);
}
