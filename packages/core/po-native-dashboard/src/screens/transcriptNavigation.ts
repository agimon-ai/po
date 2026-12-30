import type { TranscriptEntryBridge } from '@agimon-ai/po-core/native';
import type { ListHandle } from '@agimon-ai/po-native-components';
import { Data, Duration, Effect } from 'effect';

class TranscriptRevealError extends Data.TaggedError('TranscriptRevealError')<{ cause: unknown }> {}

import type { TimelineEntry } from '../components/TimelineItem';
import { nativeDashboardLogger, type NativeDashboardLogger } from './nativeDashboardLogger';

/** Resolve against final List data each time: paging and regrouping can move a call. */
export function findTranscriptRowIndex(
  rows: readonly TimelineEntry[],
  target: { entryId: string } | { toolCallId: string },
): number {
  function contains(entry: TimelineEntry): boolean {
    const matches =
      'entryId' in target
        ? entry.id === target.entryId || entry.sourceEntryId === target.entryId
        : entry.role === 'tool' &&
          (entry.payload as { toolCallId?: string } | undefined)?.toolCallId === target.toolCallId;
    return matches || entry.calls?.some(contains) === true;
  }
  return rows.findIndex(contains);
}

interface ReadingWindow {
  rows: readonly TimelineEntry[];
  retained: ReadonlySet<string>;
  requests: ReadonlyMap<string, string>;
  loadingOlder: boolean;
  older: () => boolean;
}

/** One instance per session and auth generation. Only the conversation publishes its reading window. */
export function createTranscriptNavigation(sessionId: string, options?: { logger?: NativeDashboardLogger }) {
  const logger = options?.logger ?? nativeDashboardLogger;
  let current: ReadingWindow | undefined;
  let visible = new Set<string>();
  let failed: string | undefined;
  let generation = 0;
  let active = true;
  let reading = true;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  const list = { current: null as ListHandle | null };
  const mounted = new Map<string, () => void>();
  const bridge: TranscriptEntryBridge = {
    registerTarget(owner, requestId, focus) {
      if (owner !== sessionId) return;
      if (focus) mounted.set(requestId, focus);
      else mounted.delete(requestId);
      notify();
    },
    subscribe(owner, _id, listener) {
      if (owner === sessionId) listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resolve(owner, requestId) {
      if (owner !== sessionId || !current) return undefined;
      let match: string | undefined;
      for (const [id, request] of current.requests) {
        if (request !== requestId) continue;
        if (match !== undefined) return undefined;
        match = id;
      }
      return match !== failed ? match : undefined;
    },
    isVisible(owner, id) {
      const request = current?.requests.get(id);
      return (
        active && reading && owner === sessionId && visible.has(id) && request !== undefined && mounted.has(request)
      );
    },
    async focus(owner, id) {
      const request = current?.requests.get(id);
      if (!active || !reading || !request || bridge.resolve?.(owner, request) !== id) return false;
      const attempt = ++generation;
      let lastIndex = -1;
      try {
        for (let tick = 0; tick < 40; tick++) {
          await Effect.runPromise(Effect.sleep(Duration.millis(50)));
          if (attempt !== generation || !current || bridge.resolve?.(owner, request) !== id) return false;
          const index = findTranscriptRowIndex(current.rows, { entryId: id });
          if (index < 0 || !list.current) {
            lastIndex = -1;
            continue;
          }
          if (lastIndex !== index) {
            lastIndex = index;
            const handle = list.current;
            await handle.scrollToIndex({ index, animated: false, viewPosition: 0 });
            if (attempt !== generation || handle !== list.current) return false;
            handle.recomputeViewableItems();
            continue;
          }
          const target = mounted.get(request);
          if (target && reading && visible.has(id)) {
            target();
            return true;
          }
        }
      } catch (error) {
        logger.warn('Could not focus the native transcript row', { error });
      }
      if (attempt === generation) {
        failed = id;
        notify();
      }
      return false;
    },
  };
  return {
    bridge,
    list,
    setActive(foreground: boolean, conversation: boolean) {
      active = foreground;
      reading = conversation;
      if (!active || !reading) generation++;
      if (active && reading) list.current?.recomputeViewableItems();
      notify();
    },
    cancel() {
      generation++;
    },
    update(window: ReadingWindow) {
      // FlashList tracks numeric indices: the same viewport can now contain different keys.
      if (window.requests.size && current?.rows !== window.rows) list.current?.recomputeViewableItems();
      current = window;
      if (failed && !window.retained.has(failed)) failed = undefined;
      notify();
    },
    detach() {
      generation++;
      failed = undefined;
      current = undefined;
      visible.clear();
      notify();
    },
    report(this: void, rows: readonly { key: string }[]) {
      visible = new Set(rows.map((row) => row.key));
      notify();
    },
    isMessageVisible(id: string) {
      return (
        active &&
        reading &&
        !!current?.rows.some((row) => (row.id === id || row.sourceEntryId === id) && visible.has(row.id))
      );
    },
    revealMessage(id: string, consumed: () => void) {
      const attempt = ++generation;
      const reveal = () => {
        if (attempt !== generation) {
          listeners.delete(reveal);
          return;
        }
        if (!active || !reading || !current || !list.current) return;
        const index = findTranscriptRowIndex(current.rows, { entryId: id });
        if (index < 0) return;
        listeners.delete(reveal);
        consumed();
        const handle = list.current;
        void Effect.runPromise(
          Effect.tryPromise({
            try: async () => await handle.scrollToIndex({ index, animated: false, viewPosition: 0 }),
            catch: (cause) => new TranscriptRevealError({ cause }),
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => logger.warn('Could not reveal the native message', { error: error.cause })),
            ),
          ),
        );
      };
      listeners.add(reveal);
      reveal();
      return () => {
        listeners.delete(reveal);
      };
    },
    async revealRequest(requestId: string) {
      const attempt = ++generation;
      if (!active || !reading) return false;
      let pages = 0;
      let exhausted: ReadingWindow | undefined;
      for (let tick = 0; tick < 50 && attempt === generation; tick++) {
        const id = bridge.resolve?.(sessionId, requestId);
        if (id) return bridge.focus(sessionId, id);
        if (current && current !== exhausted && !current.loadingOlder) {
          // The anchor can arrive after history reports no more pages.
          if (pages < 3 && current.older()) pages++;
          else exhausted = current;
        }
        await Effect.runPromise(Effect.sleep(Duration.millis(100)));
      }
      return false;
    },
  };
}
export type NativeTranscriptNavigation = ReturnType<typeof createTranscriptNavigation>;
