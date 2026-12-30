import type { OpenSessionRecord } from '@agimon-ai/po-core/history';
import type { PoSessionLifecycleSnapshot } from '@agimon-ai/po-core/serverPlugin';

import { selectSessionState, type SessionStateSource } from './sessionStateSelector';

/** How often the sweep looks for sessions to release. */
export const IDLE_RELEASE_INTERVAL_MS = 60_000;
/** A settled session with no viewer is released after this long; 0 disables the sweep. */
export const IDLE_RELEASE_AFTER_MS = 10 * 60_000;

export type IdleReleaseSession = SessionStateSource;

export interface IdleReleaseOptions {
  readonly sessions: () => readonly IdleReleaseSession[];
  /** Only the owning server can certify that this assistant is independently routable. */
  readonly canReleaseAssistant?: (sessionId: string) => boolean;
  /** Fallback when the hub has no authoritative `backgroundWorkActive`; true blocks the release. */
  readonly backgroundBusy: (sessionId: string) => boolean;
  /** True when the session holds an active execution or readiness lease. */
  readonly hasActiveLease?: (sessionId: string) => boolean;
  /** Optional lifecycle snapshot lookup from the owning hub. */
  readonly lifecycle?: (sessionId: string) => PoSessionLifecycleSnapshot | undefined;
  /** Optional viewer visibility check; true blocks release when a live viewer is attached. */
  readonly hasLiveViewer?: (sessionId: string) => boolean;
  /** True only when the approval authority verified every pending approval is persisted and can wake this dormant session. */
  readonly pendingApprovalsDurable?: (sessionId: string) => boolean;
  /** The hub's `dehydrateIfIdle`; it re-checks holds, approvals, input and children. */
  readonly release: (sessionId: string) => Promise<boolean>;
  readonly onError: (sessionId: string, error: unknown) => void;
  readonly afterMs?: number;
  readonly idleAfterMs?: () => number | undefined;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

export interface IdleRelease {
  sweep(): Promise<void>;
  dispose(): void;
}

/** Child, shared and coordinator sessions still require a live peer endpoint. */
export function standaloneAssistant(record: OpenSessionRecord | undefined): boolean {
  return (
    record?.bot !== undefined &&
    record.botRevision !== undefined &&
    !record.parentSessionId &&
    !record.sessionProvenance &&
    !record.coordinator &&
    !record.groups?.length &&
    !record.share
  );
}

export function releasedAssistant(record: OpenSessionRecord): boolean {
  return standaloneAssistant(record) && record.idleAssistantRevision === record.botRevision;
}

/** True when the session has settled for `afterMs` with nothing queued or running. */
export function idleReleaseCandidate(
  session: IdleReleaseSession,
  now: number,
  afterMs: number,
  backgroundBusy: (sessionId: string) => boolean,
  canReleaseAssistant?: (sessionId: string) => boolean,
  hasActiveLease?: (sessionId: string) => boolean,
  lifecycle?: PoSessionLifecycleSnapshot,
  hasLiveViewer?: (sessionId: string) => boolean,
): boolean {
  const needsBackgroundCheck = session.backgroundWorkActive !== true && session.backgroundWorkActive !== false;
  // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
  const needsAssistantCheck = session.bot !== undefined && Boolean(session.lastSettledAt);
  return selectSessionState({
    session,
    lifecycle,
    now,
    idleAfterMs: afterMs,
    hasActiveLease: hasActiveLease?.(session.id),
    hasLiveViewer: hasLiveViewer?.(session.id),
    backgroundBusy: needsBackgroundCheck ? backgroundBusy(session.id) : undefined,
    canReleaseAssistant: needsAssistantCheck ? canReleaseAssistant?.(session.id) : undefined,
  }).eligibleForIdleRelease;
}

/** po-autostop's `requestShutdown`: release through the hub instead of stopping, so the session stays dormant. */
export function autostopRelease(
  sessionId: string,
  release: (sessionId: string) => Promise<boolean>,
  onError: (error: unknown) => void,
): () => void {
  return () => void release(sessionId).catch(onError);
}

/** Releases idle sessions through the hub on a timer, one sweep at a time. */
export function createIdleRelease(options: IdleReleaseOptions): IdleRelease {
  const afterMs = options.afterMs ?? IDLE_RELEASE_AFTER_MS;
  const now = options.now ?? Date.now;
  let sweeping = false;
  let disposed = false;
  const sweep = async (): Promise<void> => {
    if (sweeping || disposed || afterMs <= 0) return;
    sweeping = true;
    try {
      const at = now();
      const sessions = options.sessions();
      const parentIds = new Set<string>();
      for (const session of sessions) {
        if (session.parentSessionId) parentIds.add(session.parentSessionId);
      }
      for (const session of sessions) {
        if (disposed) break;
        try {
          const needsBackgroundCheck = session.backgroundWorkActive !== true && session.backgroundWorkActive !== false;
          // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
          const needsAssistantCheck = session.bot !== undefined && Boolean(session.lastSettledAt);
          const state = selectSessionState({
            session,
            lifecycle: options.lifecycle?.(session.id),
            now: at,
            idleAfterMs: options.afterMs ?? options.idleAfterMs?.() ?? afterMs,
            hasActiveLease: options.hasActiveLease?.(session.id),
            hasLiveViewer: options.hasLiveViewer?.(session.id),
            hasChildSessions: parentIds.has(session.id),
            backgroundBusy: needsBackgroundCheck ? options.backgroundBusy(session.id) : undefined,
            canReleaseAssistant: needsAssistantCheck ? options.canReleaseAssistant?.(session.id) : undefined,
            pendingApprovalsDurable: options.pendingApprovalsDurable?.(session.id),
          });
          if (!state.eligibleForIdleRelease || disposed) continue;
          await options.release(session.id);
        } catch (error) {
          options.onError(session.id, error);
        }
      }
    } finally {
      sweeping = false;
    }
  };
  const timer =
    afterMs > 0
      ? setInterval(
          () => void sweep().catch((error: unknown) => options.onError('<sweep>', error)),
          options.intervalMs ?? IDLE_RELEASE_INTERVAL_MS,
        )
      : undefined;
  timer?.unref();
  return {
    sweep,
    dispose: () => {
      disposed = true;
      clearInterval(timer);
    },
  };
}
