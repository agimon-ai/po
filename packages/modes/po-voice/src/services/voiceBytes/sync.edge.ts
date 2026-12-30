export const allocateAudio = (length: number): Uint8Array<ArrayBuffer> => new Uint8Array(length);

/** Decodes base64 with Node Buffer.from(..., 'base64') compatibility via native atob(). */
export function decodeAudioBase64(input: string): Uint8Array<ArrayBuffer> {
  let normalized = '';
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i) & 0xff;
    if (code === 61) break;
    if (
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 43 ||
      code === 47
    ) {
      normalized += String.fromCharCode(code);
    } else if (code === 45) {
      normalized += '+';
    } else if (code === 95) {
      normalized += '/';
    }
  }
  const remainder = normalized.length % 4;
  if (remainder === 1) normalized = normalized.slice(0, -1);
  else if (remainder > 1) normalized = normalized.padEnd(normalized.length + (4 - remainder), '=');
  const binary = atob(normalized);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
