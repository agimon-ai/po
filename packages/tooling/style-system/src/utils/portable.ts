const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const BASE64_CHUNK_SIZE = 0x8000;

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK_SIZE) {
    chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + BASE64_CHUNK_SIZE)));
  }
  return btoa(chunks.join(''));
}

export function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

export function encodeUtf8Base64(value: string): string {
  return encodeBase64(textEncoder.encode(value));
}

export function decodeUtf8Base64(encoded: string): string {
  return textDecoder.decode(decodeBase64(encoded));
}

export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === 'string' ? textEncoder.encode(input) : Uint8Array.from(input);
  const digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let index = 0; index < digest.length; index++) {
    hex += digest[index]!.toString(16).padStart(2, '0');
  }
  return hex;
}
