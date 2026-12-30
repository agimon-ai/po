import type { Context } from '@agimon-ai/po-contract/context';
import type { SessionServiceState, TranscriptPage, TranscriptPageRequest } from '@agimon-ai/po-core/sessionProtocol';

import type { BrowserPerformanceEvent } from '../lib/browserTelemetry';
import { watchHubThread } from '../lib/transport';
import { createPagedTranscript } from './pagedTranscriptStore';
import { applySessionFrame, dropSessionStore } from './sessionStore';

const THREAD_PAGE_SIZE = 24;

/** A session id is a registry id and never starts with this, so a thread's fold cannot shadow a session's. */
const THREAD_KEY_PREFIX = 'thread:';

interface ThreadHold {
  sessionId: string;
  threadId: string;
  refs: number;
  limit: number;
  unwatch?: () => void;
  transcript?: ReturnType<typeof createPagedTranscript>;
  pendingState?: SessionServiceState;
  ready?: boolean;
}

/**
 * The page's holds on threads, counted per thread so two views of one thread
 * share one server reference. The reference survives reconnects; a newly bound
 * socket picks up holds taken before it.
 */
const holds = new Map<string, ThreadHold>();
/** What a thread fold reads its pages through: the parent session's protocol binding. */
export interface ThreadTranscriptReader {
  readTranscriptPage(request: TranscriptPageRequest, context: Context): Promise<TranscriptPage>;
}

const readers = new Map<
  string,
  { service: ThreadTranscriptReader; context: Context; record: (event: BrowserPerformanceEvent) => void }
>();

function startTranscript(held: ThreadHold, replace = false): void {
  if ((held.transcript && !replace) || !held.ready) return;
  const reader = readers.get(held.sessionId);
  if (!reader) return;
  const key = threadStoreKey(held.sessionId, held.threadId);
  const service: ThreadTranscriptReader = {
    readTranscriptPage: (request, context) =>
      reader.service.readTranscriptPage(
        {
          ...request,
          threadId: held.threadId,
          ...(request.entryId === undefined ? { limit: held.limit } : {}),
        },
        context,
      ),
  };
  held.transcript?.attachReader(service, { preserveDetached: true, context: reader.context });
  const transcript =
    held.transcript ??
    createPagedTranscript(
      key,
      service,
      (id, frame, replay) => applySessionFrame(id, frame, { replay }),
      reader.context,
      reader.record,
    );
  held.transcript = transcript;
  if (held.pendingState) transcript.publish(held.pendingState);
  void transcript.initialize().catch((error: unknown) => {
    if (held.transcript === transcript && readers.get(held.sessionId) === reader)
      applySessionFrame(key, { type: 'error', message: String(error) });
  });
}

export function bindThreadReader(
  sessionId: string,
  service: ThreadTranscriptReader,
  context: Context,
  record: (event: BrowserPerformanceEvent) => void = () => {},
): () => void {
  const reader = { service, context, record };
  readers.set(sessionId, reader);
  for (const held of holds.values()) if (held.sessionId === sessionId) startTranscript(held, true);
  return () => {
    if (readers.get(sessionId) !== reader) return;
    readers.delete(sessionId);
    for (const held of holds.values())
      if (held.sessionId === sessionId) {
        held.transcript?.detachReader();
        held.pendingState = undefined;
      }
  };
}

/** SQLite children use the same cursor window and delta reducer as their parent. */
export function applyThreadTranscriptFrame(
  sessionId: string,
  threadId: string,
  frame: Record<string, unknown>,
): boolean {
  if (frame.type !== 'transcript_state' && frame.type !== 'transcript_ready') return false;
  const held = holds.get(threadStoreKey(sessionId, threadId));
  if (!held) return true;
  held.ready = true;
  if (frame.type === 'transcript_state') held.pendingState = frame.state as SessionServiceState;
  if (!held.transcript) startTranscript(held);
  else if (held.pendingState) held.transcript.publish(held.pendingState);
  return true;
}

/** Where a thread's fold lives in the session store map. */
export function threadStoreKey(sessionId: string, threadId: string): string {
  return `${THREAD_KEY_PREFIX}${sessionId}:${threadId}`;
}

export function subscribeThread(sessionId: string, threadId: string, limit = THREAD_PAGE_SIZE): void {
  const key = threadStoreKey(sessionId, threadId);
  const held = holds.get(key);
  if (held !== undefined) {
    held.refs += 1;
    // Grow the shared window only. A preview must never reset a full tab's pages.
    if (limit > held.limit) {
      held.limit = limit;
      startTranscript(held, true);
    }
    return;
  }
  holds.set(key, { sessionId, threadId, refs: 1, limit, unwatch: watchHubThread(sessionId, threadId) });
}

export function unsubscribeThread(sessionId: string, threadId: string): void {
  const key = threadStoreKey(sessionId, threadId);
  const held = holds.get(key);
  if (held === undefined) return;
  held.refs -= 1;
  if (held.refs > 0) return;
  const release = () => {
    if (held.refs > 0 || holds.get(key) !== held) return;
    holds.delete(key);
    held.transcript?.dispose();
    held.unwatch?.();
    dropSessionStore(key);
  };
  // StrictMode can reattach the same rendered store before this turn ends.
  queueMicrotask(release);
}

/** Holds taken before a socket was bound start following their thread now. */
export function resubscribeThreads(): void {
  for (const held of holds.values()) held.unwatch ??= watchHubThread(held.sessionId, held.threadId);
}

/** A session that left takes its threads' folds and holds with it. */
export function dropThreads(sessionId: string): void {
  readers.delete(sessionId);
  for (const [key, held] of holds) {
    if (held.sessionId !== sessionId) continue;
    holds.delete(key);
    held.transcript?.dispose();
    held.unwatch?.();
    dropSessionStore(key);
  }
}

/** Include readers and holds whose parent is no longer listed. */
export function dropHostThreads(hostId: string): void {
  const ids = new Set([...readers.keys(), ...Array.from(holds.values(), (held) => held.sessionId)]);
  for (const id of ids) if (id.startsWith(hostId + '/')) dropThreads(id);
}

/** The threads currently held, for tests and diagnostics. */
export function heldThreads(): Array<{ sessionId: string; threadId: string; refs: number }> {
  return [...holds.values()].map((held) => ({ ...held }));
}

export function resetThreads(): void {
  for (const held of holds.values()) {
    held.transcript?.dispose();
    held.unwatch?.();
  }
  holds.clear();
  readers.clear();
}
