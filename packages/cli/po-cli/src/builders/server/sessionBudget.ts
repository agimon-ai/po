import type { PoSessionLifecycleSnapshot } from '@agimon-ai/po-core/serverPlugin';

import { selectSessionStates, type SessionReleaseBlocker, type SessionStateSource } from './sessionStateSelector';

/** How often the soft-budget sweep inspects live sessions. */
export const SESSION_BUDGET_INTERVAL_MS = 60_000;
/** Default soft cap for live sessions before idle candidates are ranked. */
export const SESSION_BUDGET_SOFT_CAP = 32;
/** Default operating mode: log candidate evictions without releasing sessions. */
export const SESSION_BUDGET_DEFAULT_MODE = 'observe' as const;

export type SessionBudgetMode = 'observe' | 'enforce';
export type SessionBudgetReason = 'over_soft_cap' | 'memory_pressure';

export interface SessionBudgetCandidate {
  readonly sessionId: string;
  readonly idleAgeMs: number;
  readonly idleSinceMs: number;
  readonly reasons: readonly SessionBudgetReason[];
}

export interface SessionBudgetPlan {
  readonly at: number;
  readonly liveCount: number;
  readonly softCap: number;
  readonly overCapBy: number;
  readonly memoryPressure: boolean;
  readonly triggerReasons: readonly SessionBudgetReason[];
  readonly eligibleCount: number;
  readonly protectedCount: number;
  readonly targetCount: number;
  readonly candidates: readonly SessionBudgetCandidate[];
  readonly protectedByBlocker: Readonly<Partial<Record<SessionReleaseBlocker, number>>>;
}

export interface PlanSessionBudgetInput {
  readonly sessions: readonly SessionStateSource[];
  readonly lifecycle?: (sessionId: string) => PoSessionLifecycleSnapshot | undefined;
  readonly holdCount?: (sessionId: string) => number;
  readonly hasActiveLease?: (sessionId: string) => boolean;
  readonly hasLiveViewer?: (sessionId: string) => boolean;
  readonly backgroundBusy?: (sessionId: string) => boolean;
  readonly canReleaseAssistant?: (sessionId: string) => boolean;
  readonly softCap?: number;
  readonly minIdleMs?: number;
  readonly memoryPressure?: boolean;
  readonly now: number;
}

export interface SessionBudgetOptions {
  readonly sessions: () => readonly SessionStateSource[];
  readonly lifecycle?: (sessionId: string) => PoSessionLifecycleSnapshot | undefined;
  readonly holdCount?: (sessionId: string) => number;
  readonly hasActiveLease?: (sessionId: string) => boolean;
  readonly hasLiveViewer?: (sessionId: string) => boolean;
  readonly backgroundBusy: (sessionId: string) => boolean;
  readonly canReleaseAssistant?: (sessionId: string) => boolean;
  readonly memoryPressure?: () => boolean;
  /** The hub's `dehydrateIfIdle`; invoked only when `mode === 'enforce'`. */
  readonly release?: (sessionId: string) => Promise<boolean>;
  readonly onCandidate?: (candidate: SessionBudgetCandidate, plan: SessionBudgetPlan) => void;
  readonly onPlan?: (plan: SessionBudgetPlan) => void;
  readonly onError: (sessionId: string, error: unknown) => void;
  readonly mode?: SessionBudgetMode;
  readonly softCap?: number;
  readonly minIdleMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
}

export interface SessionBudget {
  sweep(): Promise<SessionBudgetPlan | undefined>;
  dispose(): void;
}

/**
 * Pure soft-budget planner built on `selectSessionStates`.
 * Ranks eligible idle sessions oldest-first while never proposing running,
 * viewer-held, lease-held, child-owning, or live `awaitingInput` sessions.
 */
export function planSessionBudget(input: PlanSessionBudgetInput): SessionBudgetPlan {
  const softCap = Math.max(0, input.softCap ?? SESSION_BUDGET_SOFT_CAP);
  const memoryPressure = input.memoryPressure === true;
  const states = selectSessionStates({
    sessions: input.sessions,
    lifecycle: input.lifecycle,
    now: input.now,
    idleAfterMs: Math.max(0, input.minIdleMs ?? 0),
    holdCount: input.holdCount,
    hasActiveLease: input.hasActiveLease,
    hasLiveViewer: input.hasLiveViewer,
    backgroundBusy: input.backgroundBusy,
    canReleaseAssistant: input.canReleaseAssistant,
  });

  const liveCount = states.length;
  const overCapBy = Math.max(0, liveCount - softCap);
  const triggerReasons: SessionBudgetReason[] = [];
  if (overCapBy > 0) triggerReasons.push('over_soft_cap');
  if (memoryPressure) triggerReasons.push('memory_pressure');

  const eligible: Array<{ sessionId: string; idleAgeMs: number; idleSinceMs: number }> = [];
  const protectedByBlocker: Partial<Record<SessionReleaseBlocker, number>> = {};
  let protectedCount = 0;

  for (const state of states) {
    if (state.eligibleForIdleRelease && state.idleAgeMs !== undefined && state.idleSinceMs !== undefined) {
      eligible.push({
        sessionId: state.sessionId,
        idleAgeMs: state.idleAgeMs,
        idleSinceMs: state.idleSinceMs,
      });
    } else {
      protectedCount++;
      for (const blocker of state.releaseBlockers) {
        protectedByBlocker[blocker] = (protectedByBlocker[blocker] ?? 0) + 1;
      }
    }
  }

  eligible.sort((a, b) => b.idleAgeMs - a.idleAgeMs || a.sessionId.localeCompare(b.sessionId));

  const targetCount = triggerReasons.length === 0 ? 0 : memoryPressure ? eligible.length : overCapBy;
  const candidates: SessionBudgetCandidate[] =
    targetCount === 0
      ? []
      : eligible.slice(0, targetCount).map((entry) => ({
          sessionId: entry.sessionId,
          idleAgeMs: entry.idleAgeMs,
          idleSinceMs: entry.idleSinceMs,
          reasons: triggerReasons,
        }));

  return {
    at: input.now,
    liveCount,
    softCap,
    overCapBy,
    memoryPressure,
    triggerReasons,
    eligibleCount: eligible.length,
    protectedCount,
    targetCount,
    candidates,
    protectedByBlocker,
  };
}

/**
 * Observes (or, when explicitly enabled, enforces) the soft live-session budget
 * on a timer, one sweep at a time. Observe-only is the default.
 */
export function createSessionBudget(options: SessionBudgetOptions): SessionBudget {
  const mode = options.mode ?? SESSION_BUDGET_DEFAULT_MODE;
  const now = options.now ?? Date.now;
  let sweeping = false;
  let disposed = false;

  const sweep = async (): Promise<SessionBudgetPlan | undefined> => {
    if (sweeping || disposed) return undefined;
    sweeping = true;
    try {
      const plan = planSessionBudget({
        sessions: options.sessions(),
        lifecycle: options.lifecycle,
        holdCount: options.holdCount,
        hasActiveLease: options.hasActiveLease,
        hasLiveViewer: options.hasLiveViewer,
        backgroundBusy: options.backgroundBusy,
        canReleaseAssistant: options.canReleaseAssistant,
        softCap: options.softCap,
        minIdleMs: options.minIdleMs,
        memoryPressure: options.memoryPressure?.(),
        now: now(),
      });
      options.onPlan?.(plan);
      for (const candidate of plan.candidates) {
        if (disposed) break;
        try {
          options.onCandidate?.(candidate, plan);
          if (mode === 'enforce' && options.release) {
            await options.release(candidate.sessionId);
          }
        } catch (error) {
          options.onError(candidate.sessionId, error);
        }
      }
      return plan;
    } finally {
      sweeping = false;
    }
  };

  const timer = setInterval(
    () => void sweep().catch((error: unknown) => options.onError('<sweep>', error)),
    options.intervalMs ?? SESSION_BUDGET_INTERVAL_MS,
  );
  timer.unref();

  return {
    sweep,
    dispose: () => {
      disposed = true;
      clearInterval(timer);
    },
  };
}
