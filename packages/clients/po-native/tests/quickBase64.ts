/** Node test stand-in for the native JSI codec, not a runtime fallback. */
export const fromByteArray = (bytes: Uint8Array, urlSafe = false): string =>
  Buffer.from(bytes).toString(urlSafe ? 'base64url' : 'base64');
export const toByteArray = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'base64'));
