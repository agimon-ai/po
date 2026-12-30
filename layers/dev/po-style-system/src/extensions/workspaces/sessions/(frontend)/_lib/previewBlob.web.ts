/** A Blob from base64 bytes, for PNG evidence from the server render or a bridge data URL payload. */
export function base64Blob(data: string, type: string): Blob {
  const binary = atob(data);
  return new Blob([Uint8Array.from(binary, (character) => character.charCodeAt(0))], { type });
}
