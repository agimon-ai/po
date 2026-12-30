import type { Context } from '@agimon-ai/po-contract/context';

import type { PoChildThread } from '../exports/childSession';
import type { TranscriptPage, TranscriptPageRequest } from '../exports/sessionProtocol';

const POLL_MS = 250;

type Frame = Record<string, unknown>;

interface Tail {
  readonly sessionId: string;
  readonly threadId: string;
  refs: number;
  retained: Frame[];
  stop?: () => void;
  unwatch?: () => void;
}

export interface ThreadJournals {
  readPage(
    sessionId: string,
    threadId: string,
    request: TranscriptPageRequest,
    context: Context,
  ): Promise<TranscriptPage>;
  subscribe(sessionId: string, threadId: string): Frame[];
  unsubscribe(sessionId: string, threadId: string): void;
  onFrame(listener: (event: { sessionId: string; threadId: string; frame: Frame }) => void): () => void;
  close(): void;
}

function keyOf(sessionId: string, threadId: string): string {
  return `${sessionId}\n${threadId}`;
}

/** Follows child transcripts only while at least one browser thread is subscribed. */
export function createThreadJournals(options: {
  resolve(sessionId: string, threadId: string): PoChildThread | undefined;
  /** Calls `ready` once the thread may resolve; undefined when its owner cannot say, so the thread is polled. */
  watch?(sessionId: string, threadId: string, ready: () => void): (() => void) | undefined;
}): ThreadJournals {
  const tails = new Map<string, Tail>();
  const listeners = new Set<(event: { sessionId: string; threadId: string; frame: Frame }) => void>();
  let timer: ReturnType<typeof setInterval> | undefined;

  const emit = (tail: Tail, frame: Frame): void => {
    for (const listener of listeners) listener({ sessionId: tail.sessionId, threadId: tail.threadId, frame });
  };
  // A thread waits until its run appears; then it follows the run's live state, or reads as finished.
  const advance = (tail: Tail): Frame[] => {
    if (tail.stop) return [];
    const thread = options.resolve(tail.sessionId, tail.threadId);
    if (!thread) {
      tail.unwatch ??= options.watch?.(tail.sessionId, tail.threadId, () => {
        // A late readiness call must not revive a tail that was unsubscribed or closed.
        if (tails.get(keyOf(tail.sessionId, tail.threadId)) !== tail) return;
        tail.unwatch = undefined;
        for (const frame of advance(tail)) emit(tail, frame);
        syncTimer();
      });
      return [];
    }
    tail.unwatch?.();
    tail.unwatch = undefined;
    const state = thread.state;
    if (state) {
      tail.stop = state.subscribe((value) => {
        const frame = { type: 'transcript_state', state: value };
        tail.retained = [frame];
        emit(tail, frame);
      });
      tail.retained = [{ type: 'transcript_state', state: state.value }];
    } else {
      tail.stop = () => undefined;
      tail.retained = [{ type: 'transcript_ready' }];
    }
    return tail.retained;
  };
  const syncTimer = (): void => {
    const waiting = [...tails.values()].some((tail) => !tail.stop && !tail.unwatch);
    if (waiting && timer === undefined) timer = setInterval(tick, POLL_MS);
    if (!waiting && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
  function tick(): void {
    // Watched tails wait for their owner's readiness call instead of the poll.
    for (const tail of tails.values()) if (!tail.unwatch) for (const frame of advance(tail)) emit(tail, frame);
    syncTimer();
  }

  return {
    async readPage(sessionId, threadId, request, context) {
      const thread = options.resolve(sessionId, threadId);
      if (!thread) throw new Error('Child transcript not found');
      const { threadId: _threadId, ...query } = request;
      return thread.readTranscriptPage(query, context.abortSignal);
    },
    subscribe(sessionId, threadId) {
      const key = keyOf(sessionId, threadId);
      const tail = tails.get(key) ?? { sessionId, threadId, refs: 0, retained: [] };
      if (!tails.has(key)) tails.set(key, tail);
      tail.refs += 1;
      advance(tail);
      syncTimer();
      return [...tail.retained];
    },
    unsubscribe(sessionId, threadId) {
      const key = keyOf(sessionId, threadId);
      const tail = tails.get(key);
      if (tail === undefined) return;
      tail.refs -= 1;
      if (tail.refs <= 0) {
        tail.stop?.();
        tail.unwatch?.();
        tails.delete(key);
      }
      syncTimer();
    },
    onFrame(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
      for (const tail of tails.values()) {
        tail.stop?.();
        tail.unwatch?.();
      }
      tails.clear();
      listeners.clear();
    },
  };
}
