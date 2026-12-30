import { Semaphore } from 'effect';

import { DEFAULT_CHILD_TURN_CONCURRENCY } from '../../child/adapters/childRunSupervisor';
import type { HeadlessSessionHost, HeadlessSessionHostOptions } from '../types/headlessSessionHost';
import type {
  HeadlessSessionCloseOptions,
  HeadlessSessionManager,
  HeadlessSessionManagerCreateOptions,
} from '../types/headlessSessionManager';
import { createHeadlessSessionHost } from './headlessSessionHost';

export function createHeadlessSessionManager(
  defaults: Pick<HeadlessSessionHostOptions, 'publishSelectionStatus' | 'contextGroups'> = {},
): HeadlessSessionManager {
  const sessions = new Map<string, HeadlessSessionHost>();
  // Also used without a hub. Keep construction of the same resource exclusive across the await.
  const constructing = new Set<string>();
  const childTurnSemaphore = Semaphore.makeUnsafe(DEFAULT_CHILD_TURN_CONCURRENCY);
  let closed = false;
  let closePromise: Promise<void> | undefined;

  const closeSession = async (sessionId: string, options?: HeadlessSessionCloseOptions): Promise<void> => {
    const session = sessions.get(sessionId);
    if (!session) return;
    sessions.delete(sessionId);
    await session.dispose(options);
  };

  return {
    async create(options: HeadlessSessionManagerCreateOptions): Promise<HeadlessSessionHost> {
      if (closed) throw new Error('The headless session manager is closed.');
      const { signal, sessionId, ...hostOptions } = options;
      if (sessions.has(sessionId) || constructing.has(sessionId))
        throw new Error(`Session '${sessionId}' already exists.`);
      signal?.throwIfAborted();
      constructing.add(sessionId);
      try {
        const session = await createHeadlessSessionHost({
          childTurnSemaphore,
          ...defaults,
          ...hostOptions,
          sessionId,
        } as HeadlessSessionHostOptions);
        if (closed || signal?.aborted) {
          await session.dispose();
          if (closed) throw new Error('The headless session manager closed during session creation.');
          signal?.throwIfAborted();
        }
        sessions.set(sessionId, session);
        return session;
      } finally {
        constructing.delete(sessionId);
      }
    },
    get: (sessionId) => sessions.get(sessionId),
    sessions: () => [...sessions.values()],
    closeSession,
    close(): Promise<void> {
      closePromise ??= (async () => {
        if (closed) return;
        closed = true;
        const active = [...sessions.values()].reverse();
        sessions.clear();
        const outcomes = await Promise.allSettled(
          active.map((session) => session.dispose({ reason: 'host_shutdown' })),
        );
        const failures = outcomes
          .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
          .map((outcome) => outcome.reason);
        if (failures.length) throw new AggregateError(failures, 'Headless session manager shutdown failed');
      })();
      return closePromise;
    },
  };
}
