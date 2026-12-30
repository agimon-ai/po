import type { PrivateRelayFrame } from './type';

export const PRIVATE_RELAY_MAX_PAYLOAD_BYTES = 64 * 1024;
const HEADER_BYTES = 10;
const VERSION = 1;
const MAX_UINT32 = 0xffff_ffff;
const kinds = ['request', 'reply', 'chunk', 'end', 'cancel', 'credit'] as const;

function hasPayload(kind: PrivateRelayFrame['kind']): kind is 'request' | 'reply' | 'chunk' {
  return kind === 'request' || kind === 'reply' || kind === 'chunk';
}

function validSequence(kind: PrivateRelayFrame['kind'], sequence: number): boolean {
  if (!Number.isInteger(sequence) || sequence < 0 || sequence > MAX_UINT32) return false;
  if (kind === 'request' || kind === 'reply') return sequence === 0;
  return kind === 'cancel' || sequence > 0;
}

/** Record size is independent of the HTTP body limit. A body is a sequence of bounded chunks. */
export function encodePrivateRelayFrame(frame: PrivateRelayFrame): Uint8Array {
  const kind = kinds.indexOf(frame.kind);
  const payload = 'payload' in frame ? frame.payload : undefined;
  const size = payload?.byteLength ?? 0;
  if (
    kind < 0 ||
    !Number.isInteger(frame.exchangeId) ||
    frame.exchangeId < 1 ||
    frame.exchangeId > MAX_UINT32 ||
    !validSequence(frame.kind, frame.sequence) ||
    hasPayload(frame.kind) !== size > 0 ||
    size > PRIVATE_RELAY_MAX_PAYLOAD_BYTES
  ) {
    throw new Error('Invalid private relay frame.');
  }
  const bytes = new Uint8Array(HEADER_BYTES + size);
  const header = new DataView(bytes.buffer);
  header.setUint8(0, VERSION);
  header.setUint8(1, kind);
  header.setUint32(2, frame.exchangeId);
  header.setUint32(6, frame.sequence);
  if (payload) bytes.set(payload, HEADER_BYTES);
  return bytes;
}

/** Decode only after opening the authenticated channel. Ordering across records belongs to the exchange. */
export function decodePrivateRelayFrame(bytes: Uint8Array): PrivateRelayFrame | undefined {
  const size = bytes.byteLength - HEADER_BYTES;
  if (size < 0 || size > PRIVATE_RELAY_MAX_PAYLOAD_BYTES) return undefined;
  const header = new DataView(bytes.buffer, bytes.byteOffset, HEADER_BYTES);
  if (header.getUint8(0) !== VERSION) return undefined;
  const kind = kinds[header.getUint8(1)];
  const exchangeId = header.getUint32(2);
  const sequence = header.getUint32(6);
  if (kind === undefined || exchangeId === 0 || !validSequence(kind, sequence)) return undefined;
  if (hasPayload(kind)) {
    return size > 0 ? { kind, exchangeId, sequence, payload: bytes.subarray(HEADER_BYTES) } : undefined;
  }
  return size === 0 ? { kind, exchangeId, sequence } : undefined;
}
