import type { PoHubChannel, PoHubChannelSource, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import { Effect } from 'effect';

import { IOS_ERROR_CODES } from '../../../../../../constants/ios';
import { IosError } from '../../../../../../dataTypes/iosErrors';
import type { IosActivityReader } from '../../../../../../services/iosActivity/type';
import type { IosInvocation } from '../../../../../../services/iosInvocation';
import { iosActivityChannel, iosActivityReaderEvent, type IosActivityPayload } from '../../../../../../types/iosUi';

const POLL_INTERVAL_MS = 2_000;
const MAX_RETRY_MS = 30_000;

// Native errors can include paths, device IDs and command output. Only log known categories.
function failureReason(error: unknown): string {
  if (isReloading(error)) return 'reloading';
  if (error instanceof IosError && IOS_ERROR_CODES.includes(error.code)) return error.code;
  if (error instanceof Error && error.name === 'TimeoutError') return 'timeout';
  if (error instanceof Error && error.name === 'AbortError') return 'interrupted';
  if (error && typeof error === 'object' && 'code' in error) {
    switch (error.code) {
      case 'ETIMEDOUT':
        return 'timeout';
      case 'EPERM':
      case 'EACCES':
        return 'permission-denied';
      case 'ENOENT':
        return 'not-found';
      case 'SQLITE_BUSY':
        return 'database-busy';
    }
  }
  return 'unknown';
}

const readFailure: IosActivityPayload = {
  supported: false,
  devices: [],
  error: 'Po could not read this session’s iOS devices.',
};
const unavailable: IosActivityPayload = { supported: false, devices: [], error: 'The iOS pool is not connected.' };

interface SessionState {
  scope: PoHubSessionScope;
  reader?: IosActivityReader;
  payload: IosActivityPayload;
  pending: boolean;
  failures: number;
  viewing: boolean;
  polling: AbortController | undefined;
  unsubscribe(): void;
}

/** Metadata only. Screen capture is a separate authenticated, session-bound request. */
export function createIosActivityChannel(
  invocation: IosInvocation,
  pending: Set<Promise<unknown>>,
  intervalMs = POLL_INTERVAL_MS,
): PoHubChannel {
  return {
    frameType: iosActivityChannel,
    start(host) {
      const sessions = new Map<string, SessionState>();
      const activeViewers = new Set<string>();
      let closed = false;
      const poll = async (session: SessionState) => {
        if (closed || !session.viewing || session.pending || !session.reader) return;
        const reader = session.reader;
        const signal = session.polling?.signal;
        session.pending = true;
        try {
          const payload = await reader.read(signal);
          if (
            signal?.aborted ||
            closed ||
            !session.viewing ||
            sessions.get(session.scope.sessionId) !== session ||
            session.reader !== reader
          )
            return;
          session.failures = 0;
          if (JSON.stringify(session.payload) !== JSON.stringify(payload)) {
            session.payload = payload;
            host.publish(session.scope.sessionId, payload);
          }
        } catch (error) {
          if (
            !signal?.aborted &&
            !closed &&
            session.viewing &&
            sessions.get(session.scope.sessionId) === session &&
            session.reader === reader
          ) {
            session.failures++;
            if (session.payload !== readFailure) {
              session.payload = readFailure;
              host.publish(session.scope.sessionId, readFailure);
            }
            if (session.failures === 1) {
              await invocation.runExit(
                Effect.logWarning('iOS Activity could not read the session device inventory.', {
                  reason: failureReason(error),
                }),
              );
            }
          }
        } finally {
          session.pending = false;
        }
      };
      const stopSessionPolling = (session: SessionState) => {
        session.polling?.abort();
        session.polling = undefined;
        session.failures = 0;
        session.payload = unavailable;
      };
      const startSessionPolling = (session: SessionState) => {
        if (closed || !session.viewing || !session.reader || session.polling) return;
        session.polling = new AbortController();
        const job = invocation.runExit(
          Effect.forever(
            Effect.gen(function* () {
              yield* Effect.promise(() => poll(session));
              const delay =
                session.failures === 0 ? intervalMs : Math.min(MAX_RETRY_MS, intervalMs * 2 ** session.failures);
              yield* Effect.sleep(delay);
            }),
          ),
          { signal: session.polling.signal, detached: true },
        );
        pending.add(job);
        void job.finally(() => pending.delete(job));
      };
      const source: PoHubChannelSource = {
        payloadFor(scope) {
          return sessions.get(scope.sessionId)?.payload;
        },
        viewerChanged(scope, active) {
          if (active) activeViewers.add(scope.sessionId);
          else activeViewers.delete(scope.sessionId);
          const session = sessions.get(scope.sessionId);
          if (session === undefined || session.viewing === active) return;
          session.viewing = active;
          if (active) startSessionPolling(session);
          else stopSessionPolling(session);
        },
        sessionAdded(scope) {
          if (sessions.has(scope.sessionId)) return;
          const session: SessionState = {
            scope,
            payload: unavailable,
            pending: false,
            failures: 0,
            viewing: activeViewers.has(scope.sessionId),
            polling: undefined,
            unsubscribe: () => undefined,
          };
          sessions.set(scope.sessionId, session);
          const withdraw = () => {
            stopSessionPolling(session);
            session.reader?.retirement?.removeEventListener('abort', withdraw);
            session.reader = undefined;
            host.publish(scope.sessionId, unavailable);
          };
          const unsubscribe = host.directEvents.subscribe(
            iosActivityReaderEvent,
            scope.sessionId,
            (value) => {
              if (sessions.get(scope.sessionId) !== session) return;
              session.reader?.retirement?.removeEventListener('abort', withdraw);
              session.reader =
                value && typeof value === 'object' && typeof (value as IosActivityReader).read === 'function'
                  ? (value as IosActivityReader)
                  : undefined;
              if (!session.reader || session.reader.retirement?.aborted) return withdraw();
              session.reader.retirement?.addEventListener('abort', withdraw, { once: true });
              // Replay can be synchronous. The viewer owns even the first read, not the publisher.
              const invalidate = session.payload !== unavailable && session.viewing;
              stopSessionPolling(session);
              if (invalidate) host.publish(scope.sessionId, unavailable);
              startSessionPolling(session);
            },
            { replayLatest: true },
          );
          session.unsubscribe = () => {
            session.reader?.retirement?.removeEventListener('abort', withdraw);
            unsubscribe();
          };
        },
        sessionRemoved(sessionId) {
          const session = sessions.get(sessionId);
          if (session !== undefined) {
            session.viewing = false;
            stopSessionPolling(session);
            session.unsubscribe();
          }
          sessions.delete(sessionId);
        },
        close() {
          closed = true;
          activeViewers.clear();
          for (const session of sessions.values()) {
            session.viewing = false;
            stopSessionPolling(session);
            session.unsubscribe();
          }
          sessions.clear();
        },
      };
      return source;
    },
  };
}

export default createIosActivityChannel;
