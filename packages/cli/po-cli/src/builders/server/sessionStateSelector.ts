import type { HeadlessHubSession } from '@agimon-ai/po-core/headlessHub';
import type { PoSessionLifecycleSnapshot, PoSessionLifecycleState } from '@agimon-ai/po-core/serverPlugin';

/** Fields from `HeadlessHubSession` needed to derive the unified read model. */
export type SessionStateSource = Pick<
  HeadlessHubSession,
  | 'id'
  // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
  | 'bot'
  | 'phase'
  | 'phaseSince'
  | 'lastSettledAt'
  | 'pendingMessageCount'
  | 'awaitingInput'
  | 'pendingApprovalCount'
  | 'pendingAsks'
  | 'backgroundWorkActive'
  | 'parentSessionId'
>;

export type SessionExecutionState = 'idle' | 'running' | 'awaiting_input' | 'background_busy' | 'unknown';

export type SessionViewerVisibility = 'visible' | 'held' | 'none';

export type SessionReleaseBlocker =
  | 'lifecycle_not_ready'
  | 'not_idle'
  | 'assistant_missing_settled_at'
  | 'assistant_not_releasable'
  | 'pending_messages'
  | 'awaiting_input'
  | 'pending_approvals'
  | 'pending_asks'
  | 'has_children'
  | 'active_lease'
  | 'viewer_visible'
  | 'background_busy'
  | 'missing_idle_timestamp'
  | 'idle_window_not_elapsed';

export interface SelectSessionStateInput {
  readonly session: SessionStateSource;
  readonly lifecycle?: PoSessionLifecycleSnapshot;
  readonly now: number;
  readonly idleAfterMs?: number;
  readonly holdCount?: number;
  readonly hasActiveLease?: boolean;
  readonly hasLiveViewer?: boolean;
  readonly hasChildSessions?: boolean;
  readonly backgroundBusy?: boolean;
  readonly canReleaseAssistant?: boolean;
  /** True only when the approval authority verified every pending approval is persisted and can wake this dormant session. */
  readonly pendingApprovalsDurable?: boolean;
}

export interface SelectSessionStatesInput {
  readonly sessions: readonly SessionStateSource[];
  readonly lifecycle?: (sessionId: string) => PoSessionLifecycleSnapshot | undefined;
  readonly now: number;
  readonly idleAfterMs?: number;
  readonly holdCount?: (sessionId: string) => number;
  readonly hasActiveLease?: (sessionId: string) => boolean;
  readonly hasLiveViewer?: (sessionId: string) => boolean;
  readonly backgroundBusy?: (sessionId: string) => boolean;
  readonly canReleaseAssistant?: (sessionId: string) => boolean;
  /** True only when the approval authority verified every pending approval is persisted and can wake this dormant session. */
  readonly pendingApprovalsDurable?: (sessionId: string) => boolean;
}

export interface SessionStateReadModel {
  readonly sessionId: string;
  readonly lifecycleState: PoSessionLifecycleState | 'unknown';
  readonly lifecycleSince?: string;
  readonly attemptId?: number;
  readonly execution: SessionExecutionState;
  readonly phase: NonNullable<SessionStateSource['phase']> | 'unknown';
  readonly viewerVisibility: SessionViewerVisibility;
  readonly holdCount: number;
  readonly hasActiveLease: boolean;
  readonly hasLiveViewer: boolean;
  readonly pendingMessageCount: number;
  readonly pendingApprovalCount: number;
  readonly pendingAskCount: number;
  readonly awaitingInput: boolean;
  readonly backgroundWorkActive: boolean | null | undefined;
  readonly backgroundBusy: boolean;
  readonly hasChildSessions: boolean;
  readonly isAssistant: boolean;
  readonly canReleaseAssistant: boolean;
  readonly idleSinceMs: number | undefined;
  readonly idleAgeMs: number | undefined;
  readonly eligibleForIdleRelease: boolean;
  readonly releaseBlockers: readonly SessionReleaseBlocker[];
}

function countPendingAsks(pendingAsks: SessionStateSource['pendingAsks']): number {
  if (!pendingAsks) return 0;
  let total = 0;
  for (const count of Object.values(pendingAsks)) {
    if (Number.isFinite(count) && count > 0) total += count;
  }
  return total;
}

function deriveExecutionState(
  phase: SessionStateReadModel['phase'],
  awaitingInput: boolean,
  backgroundBusy: boolean,
): SessionExecutionState {
  if (awaitingInput) return 'awaiting_input';
  if (phase === 'turn' || phase === 'compaction' || phase === 'retry') return 'running';
  if (backgroundBusy) return 'background_busy';
  if (phase === 'idle') return 'idle';
  return 'unknown';
}

function deriveViewerVisibility(
  hasLiveViewer: boolean,
  holdCount: number,
  hasActiveLease: boolean,
): SessionViewerVisibility {
  if (hasLiveViewer) return 'visible';
  if (holdCount > 0 || hasActiveLease) return 'held';
  return 'none';
}

/**
 * Pure read selector combining session lifecycle, execution, and viewer visibility
 * from existing contracts without introducing a second source of truth or sync channel.
 */
export function selectSessionState(input: SelectSessionStateInput): SessionStateReadModel {
  const { session, lifecycle, now, idleAfterMs } = input;
  const lifecycleState: SessionStateReadModel['lifecycleState'] = lifecycle?.state ?? 'unknown';
  const phase: SessionStateReadModel['phase'] = session.phase ?? 'unknown';
  const holdCount = Math.max(0, input.holdCount ?? 0);
  const hasActiveLease = input.hasActiveLease === true || holdCount > 0;
  const hasLiveViewer = input.hasLiveViewer === true;
  const hasChildSessions = input.hasChildSessions === true;
  const awaitingInput = session.awaitingInput === true;
  const pendingMessageCount = Math.max(0, session.pendingMessageCount ?? 0);
  const pendingApprovalCount = Math.max(0, session.pendingApprovalCount ?? 0);
  const pendingAskCount = countPendingAsks(session.pendingAsks);
  // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
  const isAssistant = session.bot !== undefined;
  const canReleaseAssistant = !isAssistant || input.canReleaseAssistant === true;
  const backgroundBusy =
    session.backgroundWorkActive === true
      ? true
      : session.backgroundWorkActive === false
        ? false
        : input.backgroundBusy === true;
  const parsedSince = Date.parse(session.lastSettledAt ?? session.phaseSince ?? '');
  const idleSinceMs = Number.isFinite(parsedSince) ? parsedSince : undefined;
  const idleAgeMs = idleSinceMs === undefined ? undefined : now - idleSinceMs;

  const releaseBlockers: SessionReleaseBlocker[] = [];
  if (lifecycle !== undefined && lifecycle.state !== 'ready') releaseBlockers.push('lifecycle_not_ready');
  if (phase !== 'idle') releaseBlockers.push('not_idle');
  if (isAssistant) {
    if (!session.lastSettledAt) releaseBlockers.push('assistant_missing_settled_at');
    if (!canReleaseAssistant) releaseBlockers.push('assistant_not_releasable');
  }
  if (pendingMessageCount > 0) releaseBlockers.push('pending_messages');
  if (awaitingInput) releaseBlockers.push('awaiting_input');
  if (pendingApprovalCount > 0 && input.pendingApprovalsDurable !== true) releaseBlockers.push('pending_approvals');
  if (pendingAskCount > 0) releaseBlockers.push('pending_asks');
  if (hasChildSessions) releaseBlockers.push('has_children');
  if (hasActiveLease) releaseBlockers.push('active_lease');
  if (hasLiveViewer) releaseBlockers.push('viewer_visible');
  if (backgroundBusy) releaseBlockers.push('background_busy');
  if (idleSinceMs === undefined) releaseBlockers.push('missing_idle_timestamp');
  else if (idleAfterMs !== undefined && now - idleSinceMs < idleAfterMs)
    releaseBlockers.push('idle_window_not_elapsed');

  return {
    sessionId: session.id,
    lifecycleState,
    ...(lifecycle?.since === undefined ? {} : { lifecycleSince: lifecycle.since }),
    ...(lifecycle?.attemptId === undefined ? {} : { attemptId: lifecycle.attemptId }),
    execution: deriveExecutionState(phase, awaitingInput, backgroundBusy),
    phase,
    viewerVisibility: deriveViewerVisibility(hasLiveViewer, holdCount, hasActiveLease),
    holdCount,
    hasActiveLease,
    hasLiveViewer,
    pendingMessageCount,
    pendingApprovalCount,
    pendingAskCount,
    awaitingInput,
    backgroundWorkActive: session.backgroundWorkActive,
    backgroundBusy,
    hasChildSessions,
    isAssistant,
    canReleaseAssistant,
    idleSinceMs,
    idleAgeMs,
    eligibleForIdleRelease: releaseBlockers.length === 0,
    releaseBlockers,
  };
}

/** Projects a consistent read model across all currently known sessions, including child ownership. */
export function selectSessionStates(input: SelectSessionStatesInput): readonly SessionStateReadModel[] {
  const parentIds = new Set<string>();
  for (const session of input.sessions) {
    if (session.parentSessionId) parentIds.add(session.parentSessionId);
  }
  return input.sessions.map((session) => {
    const needsBackgroundCheck = session.backgroundWorkActive !== true && session.backgroundWorkActive !== false;
    // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
    const needsAssistantCheck = session.bot !== undefined && Boolean(session.lastSettledAt);
    return selectSessionState({
      session,
      lifecycle: input.lifecycle?.(session.id),
      now: input.now,
      idleAfterMs: input.idleAfterMs,
      holdCount: input.holdCount?.(session.id),
      hasActiveLease: input.hasActiveLease?.(session.id),
      hasLiveViewer: input.hasLiveViewer?.(session.id),
      hasChildSessions: parentIds.has(session.id),
      backgroundBusy: needsBackgroundCheck ? input.backgroundBusy?.(session.id) : undefined,
      canReleaseAssistant: needsAssistantCheck ? input.canReleaseAssistant?.(session.id) : undefined,
      pendingApprovalsDurable: input.pendingApprovalsDurable?.(session.id),
    });
  });
}
