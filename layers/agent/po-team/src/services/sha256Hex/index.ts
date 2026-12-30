import { Hex } from 'effect/encoding';

/** Portable fallback for standalone runners without an invocation-bound digest. */
export async function webSha256Hex(text: string): Promise<string> {
  return Hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}
