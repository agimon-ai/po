import type { PoSessionLifecycleSnapshot } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createSessionBudget,
  planSessionBudget,
  SESSION_BUDGET_DEFAULT_MODE,
  SESSION_BUDGET_INTERVAL_MS,
  SESSION_BUDGET_SOFT_CAP,
} from '../../src/builders/server/sessionBudget';
import type { SessionStateSource } from '../../src/builders/server/sessionStateSelector';

const NOW = Date.parse('2026-01-01T02:00:00.000Z');

function idleSession(id: string, minutesAgo: number, extra: Partial<SessionStateSource> = {}): SessionStateSource {
  return {
    id,
    phase: 'idle',
    lastSettledAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
    backgroundWorkActive: false,
    ...extra,
  };
}

function lifecycle(state: PoSessionLifecycleSnapshot['state'], sessionId: string): PoSessionLifecycleSnapshot {
  return {
    sessionId,
    state,
    since: new Date(NOW - 30 * 60_000).toISOString(),
    attemptId: 1,
  };
}

describe('sessionBudget', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses observe-only plan defaults', () => {
    expect(SESSION_BUDGET_DEFAULT_MODE).toBe('observe');
    expect(SESSION_BUDGET_SOFT_CAP).toBe(32);
    expect(SESSION_BUDGET_INTERVAL_MS).toBe(60_000);
  });

  it('ranks 100 sessions oldest-first and protects running, held, viewer, child-owning, and awaitingInput sessions', () => {
    const protectedSessions: SessionStateSource[] = [
      idleSession('prot-running-turn', 120, { phase: 'turn' }),
      idleSession('prot-running-compaction', 119, { phase: 'compaction' }),
      idleSession('prot-running-retry', 118, { phase: 'retry' }),
      idleSession('prot-viewer', 117),
      idleSession('prot-lease-hold', 116),
      idleSession('prot-active-lease', 115),
      idleSession('prot-parent', 114),
      idleSession('prot-awaiting-input', 113, { awaitingInput: true }),
      idleSession('prot-pending-approval', 112, { pendingApprovalCount: 1 }),
      idleSession('prot-pending-ask', 111, { pendingAsks: { question: 1 } }),
      idleSession('prot-pending-message', 110, { pendingMessageCount: 2 }),
      idleSession('prot-background-active', 109, { backgroundWorkActive: true }),
      idleSession('prot-background-fallback', 108, { backgroundWorkActive: undefined }),
      idleSession('prot-lifecycle-opening', 107),
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      idleSession('prot-assistant-unreleasable', 106, { bot: {} }),
      idleSession('prot-missing-timestamp', 105, { lastSettledAt: undefined, phaseSince: undefined }),
    ];

    const eligibleCount = 100 - protectedSessions.length;
    const eligibleSessions: SessionStateSource[] = Array.from({ length: eligibleCount }, (_, index) => {
      const id = `idle-${String(index).padStart(2, '0')}`;
      const minutesAgo = index === 0 ? 50 : index + 1;
      return idleSession(id, minutesAgo, index === 10 ? { parentSessionId: 'prot-parent' } : {});
    });

    const allSessions = [...protectedSessions, ...eligibleSessions];
    expect(allSessions).toHaveLength(100);

    const plan = planSessionBudget({
      sessions: allSessions,
      now: NOW,
      softCap: 32,
      lifecycle: (id) => (id === 'prot-lifecycle-opening' ? lifecycle('opening', id) : lifecycle('ready', id)),
      holdCount: (id) => (id === 'prot-lease-hold' ? 2 : 0),
      hasActiveLease: (id) => id === 'prot-active-lease',
      hasLiveViewer: (id) => id === 'prot-viewer',
      backgroundBusy: (id) => id === 'prot-background-fallback',
      canReleaseAssistant: () => false,
    });

    expect(plan.liveCount).toBe(100);
    expect(plan.softCap).toBe(32);
    expect(plan.overCapBy).toBe(68);
    expect(plan.memoryPressure).toBe(false);
    expect(plan.triggerReasons).toEqual(['over_soft_cap']);
    expect(plan.eligibleCount).toBe(eligibleCount);
    expect(plan.protectedCount).toBe(protectedSessions.length);
    expect(plan.eligibleCount + plan.protectedCount).toBe(100);
    expect(plan.targetCount).toBe(68);
    expect(plan.candidates).toHaveLength(68);

    const candidateIds = new Set(plan.candidates.map((c) => c.sessionId));
    for (const protectedSession of protectedSessions) {
      expect(candidateIds.has(protectedSession.id)).toBe(false);
    }

    for (let i = 1; i < plan.candidates.length; i++) {
      expect(plan.candidates[i - 1]!.idleAgeMs).toBeGreaterThanOrEqual(plan.candidates[i]!.idleAgeMs);
    }

    expect(plan.candidates[0]!.sessionId).toBe('idle-83');
    expect(plan.candidates[0]!.idleAgeMs).toBe(84 * 60_000);
    expect(plan.candidates.every((c) => c.reasons.length === 1 && c.reasons[0] === 'over_soft_cap')).toBe(true);

    expect(plan.protectedByBlocker.viewer_visible).toBe(1);
    expect(plan.protectedByBlocker.active_lease).toBe(2);
    expect(plan.protectedByBlocker.has_children).toBe(1);
    expect(plan.protectedByBlocker.awaiting_input).toBe(1);
    expect(plan.protectedByBlocker.pending_approvals).toBe(1);
    expect(plan.protectedByBlocker.pending_asks).toBe(1);
    expect(plan.protectedByBlocker.pending_messages).toBe(1);
    expect(plan.protectedByBlocker.background_busy).toBe(2);
    expect(plan.protectedByBlocker.lifecycle_not_ready).toBe(1);
    expect(plan.protectedByBlocker.assistant_not_releasable).toBe(1);
    expect(plan.protectedByBlocker.missing_idle_timestamp).toBe(1);
  });

  it('produces no candidates when under the soft cap without memory pressure', () => {
    const plan = planSessionBudget({
      sessions: [idleSession('a', 10), idleSession('b', 20)],
      now: NOW,
      softCap: 32,
    });
    expect(plan.overCapBy).toBe(0);
    expect(plan.triggerReasons).toEqual([]);
    expect(plan.targetCount).toBe(0);
    expect(plan.candidates).toEqual([]);
  });

  it('ranks all eligible idle sessions under memory pressure even below soft cap', () => {
    const plan = planSessionBudget({
      sessions: [idleSession('young', 5), idleSession('old', 60), idleSession('running', 90, { phase: 'turn' })],
      now: NOW,
      softCap: 32,
      memoryPressure: true,
    });
    expect(plan.triggerReasons).toEqual(['memory_pressure']);
    expect(plan.candidates.map((c) => c.sessionId)).toEqual(['old', 'young']);
    expect(plan.candidates.every((c) => c.reasons.includes('memory_pressure'))).toBe(true);
  });

  it('is observe-only by default and never invokes release', async () => {
    vi.useFakeTimers();
    const release = vi.fn(async () => true);
    const onCandidate = vi.fn();
    const onPlan = vi.fn();
    const onError = vi.fn();

    const budget = createSessionBudget({
      sessions: () => [idleSession('s1', 20), idleSession('s2', 40), idleSession('s3', 10)],
      backgroundBusy: () => false,
      release,
      onCandidate,
      onPlan,
      onError,
      softCap: 1,
      now: () => NOW,
    });

    try {
      const plan = await budget.sweep();
      expect(plan?.candidates.map((c) => c.sessionId)).toEqual(['s2', 's1']);
      expect(onPlan).toHaveBeenCalledTimes(1);
      expect(onCandidate).toHaveBeenCalledTimes(2);
      expect(release).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    } finally {
      budget.dispose();
    }
  });

  it('releases strictly ranked eligible candidates in explicit enforce mode and reports errors', async () => {
    vi.useFakeTimers();
    const released: string[] = [];
    const onError = vi.fn();
    const release = vi.fn(async (id: string) => {
      if (id === 's2') throw new Error('boom');
      released.push(id);
      return true;
    });

    const budget = createSessionBudget({
      sessions: () => [idleSession('s1', 20), idleSession('s2', 40), idleSession('s3', 10), idleSession('held', 90)],
      hasLiveViewer: (id) => id === 'held',
      backgroundBusy: () => false,
      mode: 'enforce',
      release,
      onError,
      softCap: 2,
      intervalMs: 1_000,
      now: () => NOW,
    });

    try {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(release.mock.calls.map((c) => c[0])).toEqual(['s2', 's1']);
      expect(released).toEqual(['s1']);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(onError.mock.calls[0]?.[0]).toBe('s2');
    } finally {
      budget.dispose();
    }
  });
});
