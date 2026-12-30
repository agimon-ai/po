import type { JsonlRecord } from 'cc-session-io';

import type { TailFs } from './host.js';

const MAX_TAIL_BYTES = 1024 * 1024;

/** A bounded confirmation, not an integrity check of the omitted file prefix. */
export function readTailRecords(
  path: string,
  fs: TailFs,
  maxBytes = MAX_TAIL_BYTES,
): { records: JsonlRecord[]; size: number } | undefined {
  let fd: number | undefined;
  try {
    if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || maxBytes > MAX_TAIL_BYTES) return undefined;
    fd = fs.openSync(path, 'r');
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = new Uint8Array(length);
    if (fs.readSync(fd, buffer, 0, length, size - length) !== length) return undefined;
    // from the host transcript rather than reading beyond the cap.
    if (length === 0 || buffer[length - 1] !== 10) return undefined;
    const start = size > length ? buffer.indexOf(10) + 1 : 0;
    const content = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(start));
    const records: JsonlRecord[] = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      const record: unknown = JSON.parse(line);
      if (typeof record !== 'object' || record === null || !('type' in record) || typeof record.type !== 'string')
        return undefined;
      if (record.type === 'user' || record.type === 'assistant' || record.type === 'attachment') {
        if (
          !('uuid' in record) ||
          typeof record.uuid !== 'string' ||
          !record.uuid ||
          !('sessionId' in record) ||
          typeof record.sessionId !== 'string'
        )
          return undefined;
        if (
          record.type !== 'attachment' &&
          (!('message' in record) ||
            typeof record.message !== 'object' ||
            record.message === null ||
            !('content' in record.message) ||
            !(typeof record.message.content === 'string' || Array.isArray(record.message.content)))
        )
          return undefined;
      }
      records.push(record as JsonlRecord);
    }
    // Detect a concurrent append/truncate during the read, rather than confirming
    // a stale tail. A later SDK writer is still governed by query ownership.
    if (!records.length || fs.fstatSync(fd).size !== size) return undefined;
    return { records, size };
  } catch {
    return undefined; // Missing, torn or malformed tails are never safe to reuse.
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
