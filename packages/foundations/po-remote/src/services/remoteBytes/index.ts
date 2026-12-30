import type { PoHostCryptoService } from '@agimon-ai/po-contract';

export const utf8 = new TextEncoder();
// A leading BOM is payload on the wire, not an encoding marker.
export const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

export function concatBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function frameBytes(data: Uint8Array | Uint8Array[] | ArrayBuffer): Uint8Array {
  if (Array.isArray(data)) return concatBytes(data);
  return data instanceof Uint8Array ? data : new Uint8Array(data);
}

export function sha256(hostCrypto: PoHostCryptoService, data: string | Uint8Array): Uint8Array {
  if (!hostCrypto.sha256Sync) throw new Error('Remote access requires synchronous SHA-256.');
  return hostCrypto.sha256Sync(typeof data === 'string' ? utf8.encode(data) : data);
}
