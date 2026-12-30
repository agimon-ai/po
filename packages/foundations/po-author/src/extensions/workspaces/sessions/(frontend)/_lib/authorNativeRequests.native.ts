import { defineHostStore, defineSessionStore } from '@agimon-ai/po-core/native';
import type { CaptureStatusEvent, WebPluginRuntime } from '@agimon-ai/po-core/web';

import { authorCaptureContext, createAuthorCapturePacket, type AuthorCapturePacket } from './authorCapturePacket';
import type { AuthorRegionDraft, AuthorRequestRecord } from './authorViewportTypes';

const RECORD_LIMIT = 100;
const BYTE_LIMIT = 512 * 1024;
// Covers a 256-character error even when JSON escapes every character, plus status/timestamp fields.
const ACTIVE_RESERVE_BYTES = 2048;
const ERROR_CHARACTER_LIMIT = 256;
const terminal = (record: AuthorRequestRecord): boolean =>
  ['COMPLETE', 'FAILED', 'CANCELLED', 'UNTRACKED'].includes(record.status);

/** Subscribe to store, then select(state, sessionId) for only that session's history. */
export const nativeAuthorRequests = defineSessionStore<readonly AuthorRequestRecord[]>([]);
const mounts = defineHostStore<ReadonlyMap<string, object>>(new Map());

function requireSession(sessionId: string): void {
  if (!mounts.store.state.has(sessionId)) throw new Error('Native Author requests require a mounted session.');
}

function bytes(value: unknown): number {
  let size = 0;
  for (const character of JSON.stringify(value)) {
    const code = character.codePointAt(0)!;
    size += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return size;
}

function bound(records: readonly AuthorRequestRecord[]): readonly AuthorRequestRecord[] {
  const next = [...records];
  while (
    next.length > RECORD_LIMIT ||
    bytes(next) + next.filter((record) => !terminal(record)).length * ACTIVE_RESERVE_BYTES > BYTE_LIMIT
  ) {
    const index = next.findIndex(terminal);
    if (index < 0) throw new Error('Author request history is full while active requests are still running.');
    next.splice(index, 1);
  }
  return next;
}

function comparableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)))
      : item,
  );
}

/** Record before submitCapture. Throws without changing history on validation or backpressure. */
export function recordNativeAuthorRequest(
  sessionId: string,
  packet: AuthorCapturePacket,
  regions: readonly AuthorRegionDraft[],
): void {
  requireSession(sessionId);
  if (
    packet.version !== 1 ||
    packet.captureId.trim() === '' ||
    !Number.isFinite(packet.capturedAt) ||
    packet.document.path.trim() === '' ||
    !Number.isSafeInteger(packet.document.revision) ||
    packet.document.revision < 0
  ) {
    throw new Error('Invalid Author capture identity.');
  }
  if (packet.document.imageArtifact !== undefined && packet.document.imageArtifact.sessionId !== sessionId) {
    throw new Error('Author capture belongs to another session.');
  }
  const validated = createAuthorCapturePacket(
    packet.captureId,
    packet.capturedAt,
    {
      ...packet.document,
      version: packet.document.revision,
    },
    regions,
    packet.document.alias,
  );
  if (
    comparableJson(validated) !== comparableJson(packet) ||
    regions.some((region) => region.id.trim() === '') ||
    new Set(regions.map((region) => region.id)).size !== regions.length
  ) {
    throw new Error('Author capture does not match its regions.');
  }
  // Packet regions are the bounded submitted JSON, never native evidence blobs or thumbnail handles.
  const detachedRegions: AuthorRegionDraft[] = validated.regions.map((region) => ({
    ...region,
    documentPath: validated.document.path,
    revision: validated.document.revision,
    sourceSha256: validated.document.sourceSha256,
    createdAt: validated.capturedAt,
  }));
  const record: AuthorRequestRecord = JSON.parse(
    JSON.stringify({
      id: packet.captureId,
      captureId: packet.captureId,
      documentPath: packet.document.path,
      requestText: authorCaptureContext(validated).content,
      regions: detachedRegions,
      pendingRegions: detachedRegions,
      status: 'REQUESTED',
      createdAt: packet.capturedAt,
      updatedAt: packet.capturedAt,
      revision: packet.document.revision,
      sourceSha256: packet.document.sourceSha256,
    }),
  ) as AuthorRequestRecord;
  nativeAuthorRequests.update(sessionId, (records) => {
    if (records.some((item) => item.captureId === record.captureId))
      throw new Error('Author capture already recorded.');
    return bound([...records, record]);
  });
}

function fold(sessionId: string, event: CaptureStatusEvent): void {
  if (event.sessionId !== sessionId || event.status === 'queued') return;
  nativeAuthorRequests.update(sessionId, (records) => {
    const index = records.findIndex((record) => record.captureId === event.captureId);
    const record = records[index];
    if (record === undefined || terminal(record)) return records;
    const next: AuthorRequestRecord = {
      ...record,
      status:
        event.status === 'working'
          ? 'CHANGING'
          : event.status === 'completed'
            ? 'COMPLETE'
            : event.status === 'untracked'
              ? 'UNTRACKED'
              : 'FAILED',
      currentOperation: event.status === 'working' ? 'Agent is working on this request' : undefined,
      pendingRegions: event.status === 'completed' ? [] : record.pendingRegions,
      error:
        event.status === 'error'
          ? (event.error || 'Request execution failed.').slice(0, ERROR_CHARACTER_LIMIT)
          : undefined,
      updatedAt: Date.now(),
    };
    // Reserve status/error overhead at admission, so settling never loses the active record.
    return records.map((item, position) => (position === index ? next : item));
  });
}

export function failNativeAuthorRequest(sessionId: string, captureId: string, error: unknown): void {
  requireSession(sessionId);
  fold(sessionId, {
    sessionId,
    captureId,
    status: 'error',
    error: error instanceof Error ? error.message : String(error),
  });
}

export function startNativeAuthorRequests(runtime: WebPluginRuntime): () => void {
  if (runtime.mount?.scope !== 'session') throw new Error('Native Author requests require a session mount.');
  const sessionId = runtime.mount.sessionId;
  const token = {};
  mounts.update((current) => new Map(current).set(sessionId, token));
  let active = true;
  const stop = runtime.onCaptureStatus?.((event) => {
    if (active && mounts.store.state.get(sessionId) === token) fold(sessionId, event);
  });
  return () => {
    active = false;
    stop?.();
    mounts.update((current) => {
      if (current.get(sessionId) !== token) return current;
      const next = new Map(current);
      next.delete(sessionId);
      return next;
    });
  };
}
