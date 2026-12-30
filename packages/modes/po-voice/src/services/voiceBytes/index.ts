import { allocateAudio } from './sync';

export function audioView(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function readFourCC(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(...bytes.subarray(offset, offset + 4));
}

export function copyAudio(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  const result = allocateAudio(bytes.length);
  result.set(bytes);
  return result;
}

export function joinAudio(
  chunks: readonly Uint8Array[],
  length = chunks.reduce((size, chunk) => size + chunk.length, 0),
): Uint8Array<ArrayBuffer> {
  const result = allocateAudio(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}
