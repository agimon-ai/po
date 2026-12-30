import type { VerifyFs } from './host.js';
import { readTailRecords } from './session-tail.js';

/** Bounded post-save check. Size replaces record count; the omitted head is not verified. */
export function verifyWrittenSession(
  jsonlPath: string,
  expectedSessionId: string,
  expectedBytes: number,
  fs: VerifyFs,
): string[] {
  let size: number;
  try {
    size = fs.statSync(jsonlPath).size;
  } catch (error) {
    return [`file missing after save: path=${jsonlPath} err=${error instanceof Error ? error.message : String(error)}`];
  }
  if (size !== expectedBytes) return [`byte size mismatch: expected=${expectedBytes} actual=${size} path=${jsonlPath}`];
  const tail = readTailRecords(jsonlPath, fs);
  if (!tail) return [`malformed JSONL or unreadable/torn/oversized tail: path=${jsonlPath}`];
  if (tail.size !== expectedBytes)
    return [`byte size mismatch: expected=${expectedBytes} actual=${tail.size} path=${jsonlPath}`];
  const last = tail.records.at(-1);
  if (last?.sessionId !== expectedSessionId)
    return [`sessionId drift: expected=${expectedSessionId} last=${String(last?.sessionId)}`];
  return [];
}
