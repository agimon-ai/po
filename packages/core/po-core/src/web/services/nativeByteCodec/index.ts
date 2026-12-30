import type { NativeByteCodec } from './type';

let bound: NativeByteCodec | undefined;

/** The shell binds its native implementation before evaluating compositions. */
export function bindNativeByteCodec(codec: NativeByteCodec | undefined): void {
  bound = codec;
}

function codec(): NativeByteCodec {
  if (!bound) throw new Error('The native byte codec has not been bound by the Po app shell.');
  return bound;
}

/** Encode exactly this view, including its byte offset and length. */
export function encodeBase64(bytes: Uint8Array, urlSafe = false): string {
  return codec().encode(bytes, urlSafe);
}

/** Decode Base64 with atob-compatible validation, optionally admitting the URL-safe alphabet. */
export function decodeBase64(input: string, urlSafe = false): Uint8Array<ArrayBuffer> {
  const native = codec();
  const text = (urlSafe ? input.replace(/-/gu, '+').replace(/_/gu, '/') : input).replace(/[\t\n\f\r ]/gu, '');
  const unpadded = text.endsWith('==') ? text.slice(0, -2) : text.endsWith('=') ? text.slice(0, -1) : text;
  if (
    /[^A-Za-z0-9+/]/u.test(unpadded) ||
    unpadded.length % 4 === 1 ||
    (text.includes('=') && (text.length % 4 !== 0 || text.length - unpadded.length > 2))
  )
    throw new Error('Invalid Base64 input.');
  return native.decode(unpadded.padEnd(Math.ceil(unpadded.length / 4) * 4, '='));
}
