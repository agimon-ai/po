import { Base64Url } from 'effect/encoding';

export function opaque(bytes: number): string {
  return Base64Url.encode(crypto.getRandomValues(new Uint8Array(bytes)));
}
