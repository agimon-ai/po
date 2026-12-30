import type { Context } from '@agimon-ai/po-contract/context';
import { Result } from 'effect';
import { Base64Url } from 'effect/encoding';

import type { JsonValue, TranscriptPage, TranscriptPageRequest } from '../../exports/sessionProtocol';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '../../schemas/profileIdentity';
import type { DirectHarnessRuntime, Entry } from '../../types/server/directHarnessRuntime';
import { recordTranscriptProjection } from '../platformFiles/diagnostics';
import type { TranscriptLane } from './durable';

const PAGE_SIZE = 100;
const encoder = new TextEncoder();
export const utf8Bytes = (text: string): number => encoder.encode(text).byteLength;

export const PAGE_BYTES = 8 * 1024 * 1024;
/** Raw JSON byte budget that stays within the 8 MiB outer sealed envelope after nested base64 encoding. */
export const BUFFERED_SEALED_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_PROJECTION_DEPTH = 100;
const OMITTED_TEXT = '[Transcript content omitted: entry exceeds the page byte budget.]';
// Old transcripts still hold po-vibe-lint checkpoint entries; they stay hidden.
export const INTERNAL_CUSTOM_ENTRY_TYPES = [
  'po-autocompact-state',
  'po-hook',
  'po-vibe-lint/state', // retired-name
  // Inline team.run results, kept for history recovery; the run's tool result already shows them.
  'po-team-run-result',
];
/** A projected entry id: the record's sequence, then the message's position when the record holds several. */
const ENTRY_ID = /^\d{1,15}(?::\d{1,4})?$/u;
/** Every message one record holds shares its sequence, so the first few scanned from it include the one asked for. */
const ENTRY_SCAN = 16;
/** How deep under a message an image is looked for, such as an exec call's result inside its details. */
const MAX_IMAGE_DEPTH = 32;

function isInlineImage(part: unknown): part is { type: 'image'; data: string; mimeType: string } {
  return (
    typeof part === 'object' &&
    part !== null &&
    (part as { type?: unknown }).type === 'image' &&
    typeof (part as { data?: unknown }).data === 'string' &&
    typeof (part as { mimeType?: unknown }).mimeType === 'string'
  );
}

/**
 * A client copy of message content with each image sent by reference, unchanged when it has none.
 * Never mutates `content`: the saved entry and the messages the model reads keep the data.
 */
export function referenceImages<T>(entryId: string, content: T): T {
  if (!Array.isArray(content) || !content.some(isInlineImage)) return content;
  return content.map((part: unknown, index) =>
    isInlineImage(part) ? { type: 'image', mimeType: part.mimeType, ref: { entryId, part: index } } : part,
  ) as T;
}

/** A copy of `value` with each inline image under it sent by reference to its path, or `value` itself when it holds none. */
function referenceNestedImages(entryId: string, value: unknown, path: (string | number)[]): unknown {
  if (isInlineImage(value)) return { type: 'image', mimeType: value.mimeType, ref: { entryId, path } };
  if (typeof value !== 'object' || value === null || path.length > MAX_IMAGE_DEPTH) return value;
  let copy: Record<string, unknown> | unknown[] | undefined;
  for (const [key, item] of Object.entries(value)) {
    const next = referenceNestedImages(entryId, item, [...path, Array.isArray(value) ? Number(key) : key]);
    if (next === item) continue;
    copy ??= Array.isArray(value) ? [...value] : { ...value };
    (copy as Record<string, unknown>)[key] = next;
  }
  return copy ?? value;
}

/**
 * A client copy of a message, or of a tool result shaped like one, with every image sent by reference: those in
 * `content` by part, any other, such as an exec call's result in `details`, by path. Unchanged when it has none.
 */
export function referenceMessageImages<T>(entryId: string, message: T): T {
  if (typeof message !== 'object' || message === null) return message;
  const { content, details } = message as { content?: unknown; details?: unknown };
  const nextContent = referenceImages(entryId, content);
  const nextDetails = referenceNestedImages(entryId, details, ['details']);
  if (nextContent === content && nextDetails === details) return message;
  return {
    ...message,
    ...(nextContent === content ? {} : { content: nextContent }),
    ...(nextDetails === details ? {} : { details: nextDetails }),
  } as T;
}

/** A client copy of one projected entry, its images by reference. */
export function referenceEntryImages<T>(entry: T): T {
  if (typeof entry !== 'object' || entry === null) return entry;
  const record = entry as { type?: unknown; id?: unknown; message?: unknown };
  if (record.type !== 'message') return entry;
  const message = referenceMessageImages(String(record.id), record.message);
  return message === record.message ? entry : ({ ...entry, message } as T);
}

/** Browser projection only. Durable records and model context remain unchanged. */
export function projectTranscriptEntry(entry: Entry, omitContent = false): { value: JsonValue; bytes: number } {
  entry = referenceEntryImages(entry);
  const internal = entry.type === 'custom' && INTERNAL_CUSTOM_ENTRY_TYPES.includes(entry.customType);
  if (!omitContent && !internal) {
    // Bound traversal before stringify/parse allocates a copy. Exact escaped JSON
    // bytes are still checked by the page builder below.
    let remaining = PAGE_BYTES;
    const fits = (value: unknown, depth: number): boolean => {
      if (depth > MAX_PROJECTION_DEPTH || --remaining < 0) return false;
      if (typeof value === 'string') {
        if (value.length > remaining) return false;
        remaining -= utf8Bytes(value) + 2;
        // Escapes can expand a short source string past the byte budget too.
        // eslint-disable-next-line no-control-regex -- JSON escapes control characters.
        const escapes = /["\\\u0000-\u001f\ud800-\udfff]/gu;
        let match: RegExpExecArray | null;
        while (remaining >= 0 && (match = escapes.exec(value))) {
          const code = match[0].charCodeAt(0);
          remaining -= code >= 0xd800 ? 3 : code < 32 && ![8, 9, 10, 12, 13].includes(code) ? 5 : 1;
        }
      } else if (typeof value === 'number') {
        remaining -= Number.isFinite(value) ? String(value).length : 4;
      } else if (typeof value === 'boolean' || value === null) {
        remaining -= value === false ? 5 : 4;
      } else if (typeof value === 'object') {
        remaining -= 2; // Container delimiters, in addition to its separator above.
        if (Array.isArray(value)) {
          if (value.length > remaining) return false;
          for (const item of value) if (!fits(item, depth + 1)) return false;
        } else {
          for (const key in value) {
            if (!Object.hasOwn(value, key)) continue;
            if (!fits(key, depth + 1) || !fits((value as Record<string, unknown>)[key], depth + 1)) return false;
          }
        }
      }
      return remaining >= 0;
    };
    if (fits(entry, 0)) {
      const json = JSON.stringify(entry);
      return { value: JSON.parse(json) as JsonValue, bytes: utf8Bytes(json) };
    }
  }
  const base = {
    id: entry.id,
    parentId: entry.parentId,
    timestamp: entry.timestamp,
    seq: entry.seq,
    type: entry.type,
    contentOmitted: true,
  };
  let omitted: JsonValue;
  switch (entry.type) {
    case 'message':
      omitted = {
        ...base,
        message: {
          role: entry.message.role,
          content: [{ type: 'text', text: OMITTED_TEXT }],
          timestamp: entry.timestamp,
          ...(entry.message.role === 'toolResult'
            ? {
                // safety-cap: bound omitted transcript entry metadata size
                toolCallId: entry.message.toolCallId.slice(0, 256),
                // safety-cap: bound omitted transcript entry metadata size
                toolName: entry.message.toolName.slice(0, 256),
                isError: entry.message.isError,
              }
            : {}),
        },
      };
      break;
    case 'custom':
      omitted = { ...base, customType: entry.customType, data: { contentOmitted: true } };
      break;
    case 'compaction':
      omitted = {
        ...base,
        summary: OMITTED_TEXT,
        tokensBefore: entry.tokensBefore,
        retainedTail: [],
        fromHook: entry.fromHook,
      };
      break;
    case 'branch_summary':
      omitted = { ...base, summary: OMITTED_TEXT, fromHook: entry.fromHook };
      break;
  }
  return { value: omitted, bytes: utf8Bytes(JSON.stringify(omitted)) };
}

export function transcriptCursor(
  sessionId: string,
  lane: string,
  generation: number,
  seq: number,
  position?: number,
): string {
  return Base64Url.encode(
    JSON.stringify([sessionId, lane, generation, seq, ...(position === undefined ? [] : [position])]),
  );
}

/** One saved entry in full, images included: what a client reads to show an image it was sent by reference. */
export async function readTranscriptEntry(
  lane: TranscriptLane,
  entryId: string,
  generation: number,
  context: Context,
  onPageBytes?: (bytes: number) => void,
): Promise<Omit<TranscriptPage, 'revision'>> {
  if (typeof entryId !== 'string' || !ENTRY_ID.test(entryId)) throw new Error('Invalid transcript entry');
  const seq = Number(entryId.split(':')[0]);
  const rows = await lane.findEntries({ order: 'oldestFirst', limit: ENTRY_SCAN, cursor: { seq: seq - 1 } }, context);
  const entry = rows.find((row) => row.id === entryId);
  const text = entry && JSON.stringify(entry);
  onPageBytes?.(text === undefined ? 0 : utf8Bytes(text));
  return {
    entries: text === undefined ? [] : [JSON.parse(text) as JsonValue],
    context: [],
    startCursor: null,
    endCursor: null,
    olderCursor: null,
    newerCursor: null,
    generation,
  };
}
export type TranscriptPageRuntime = Pick<DirectHarnessRuntime, 'sessionId' | 'laneName'> & {
  lane: TranscriptLane;
  /** Receives the projected entry bytes of the returned page, for telemetry. */
  onPageBytes?: (bytes: number) => void;
};

interface ParsedTranscriptRequest {
  limit: number;
  newer: boolean;
  seq: number | undefined;
  position: number | undefined;
}

export function parseTranscriptRequest(
  runtime: Pick<DirectHarnessRuntime, 'sessionId' | 'laneName'>,
  request: Pick<TranscriptPageRequest, 'cursor' | 'direction' | 'limit'>,
  generation: number,
): ParsedTranscriptRequest {
  const limit = request.limit ?? PAGE_SIZE;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE)
    throw new Error('Transcript page limit must be between 1 and 100');
  const newer = request.direction === 'newer';
  if (request.direction !== undefined && !['older', 'newer'].includes(request.direction))
    throw new Error('Invalid transcript direction');
  let seq: number | undefined;
  let position: number | undefined;
  if (request.cursor !== undefined) {
    if (typeof request.cursor !== 'string' || request.cursor.length > 1024)
      throw new Error('Invalid transcript cursor');
    let cursor: unknown;
    try {
      cursor = JSON.parse(Result.getOrThrow(Base64Url.decodeString(request.cursor)));
    } catch {
      throw new Error('Invalid transcript cursor');
    }
    if (
      !Array.isArray(cursor) ||
      ![4, 5].includes(cursor.length) ||
      (cursor.length === 5 && (!Number.isSafeInteger(cursor[4]) || cursor[4] < 0)) ||
      cursor[0] !== runtime.sessionId ||
      cursor[1] !== runtime.laneName ||
      !Number.isSafeInteger(cursor[3]) ||
      cursor[3] < 0
    )
      throw new Error('Invalid transcript cursor');
    if (cursor[2] !== generation) throw new Error('STALE_TRANSCRIPT_CURSOR');
    seq = cursor[3] as number;
    position = cursor[4] as number | undefined;
  } else if (newer) throw new Error('Loading newer entries requires a cursor');
  return { limit, newer, seq, position };
}

export interface IdentityCache {
  seq: number;
  value: JsonValue | undefined;
  bytes: number;
}

export function resolveIdentityContext(
  history: Awaited<ReturnType<TranscriptLane['readIdentities']>>,
  firstSeq: number,
  cache: IdentityCache,
): { value: JsonValue | undefined; bytes: number } {
  const identity = history?.items.findLast((item) => item.seq < firstSeq);
  const nextSeq = identity?.seq ?? -1;
  if (nextSeq !== cache.seq) {
    cache.seq = nextSeq;
    if (identity) {
      const identityEntry: Entry = {
        id: String(identity.seq),
        parentId: null,
        timestamp: 0,
        seq: identity.seq,
        type: 'custom',
        customType: PO_PROFILE_IDENTITY_ENTRY_TYPE,
        data: identity.data,
      };
      let projectedIdentity = projectTranscriptEntry(identityEntry);
      recordTranscriptProjection(projectedIdentity.bytes);
      if (projectedIdentity.bytes > PAGE_BYTES / 4) {
        projectedIdentity = projectTranscriptEntry(identityEntry, true);
      }
      cache.value = projectedIdentity.value;
      cache.bytes = projectedIdentity.bytes;
    } else {
      cache.value = undefined;
      cache.bytes = 0;
    }
  }
  return { value: cache.value, bytes: cache.bytes };
}

/** Branch-relative keyset reads never materialize the complete conversation. */
