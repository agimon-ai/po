import type { EdgeRunnerRecord } from './type';

const encoder = new TextEncoder();
const encoded = new WeakMap<EdgeRunnerRecord, { text: string; bytes: Uint8Array }>();

export function edgeOutputBytes(record: EdgeRunnerRecord): Uint8Array {
  const cached = encoded.get(record);
  if (cached?.text === record.output) return cached.bytes;
  const bytes = encoder.encode(record.output);
  encoded.set(record, { text: record.output, bytes });
  return bytes;
}

export function appendEdgeOutput(record: EdgeRunnerRecord, text: string, limit: number): void {
  const output = record.output + text;
  let start = Math.max(0, output.length - limit);
  // Keep the retained tail on a code point boundary.
  if (start > 0 && /[\uD800-\uDBFF]/u.test(output[start - 1]!) && /[\uDC00-\uDFFF]/u.test(output[start]!)) start++;
  if (start > 0) {
    record.droppedBytes += encoder.encode(output.slice(0, start)).length;
    record.truncated = true;
  }
  record.output = output.slice(start);
  edgeOutputBytes(record);
}
