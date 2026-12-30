import type { PoSessionLifecycleSnapshot } from '@agimon-ai/po-core/serverPlugin';
import { describe, expect, it, vi } from 'vitest';

import { createIdleRelease, idleReleaseCandidate } from '../../src/builders/server/idleRelease';
import {
  selectSessionState,
  selectSessionStates,
  type SessionStateSource,
} from '../../src/builders/server/sessionStateSelector';

const NOW = Date.parse('2026-01-01T01:00:00.000Z');
const TEN_MINUTES_MS = 10 * 60_000;

function baseSession(id: string, extra: Partial<SessionStateSource> = {}): SessionStateSource {
  return {
    id,
    phase: 'idle',
    lastSettledAt: new Date(NOW - 15 * 60_000).toISOString(),
    backgroundWorkActive: false,
    ...extra,
  };
}

function lifecycle(state: PoSessionLifecycleSnapshot['state'], sessionId = 's1'): PoSessionLifecycleSnapshot {
  return {
    sessionId,
    state,
    since: new Date(NOW - 20 * 60_000).toISOString(),
    attemptId: 2,
  };
}

describe('selectSessionState', () => {
  it('derives an eligible idle read model combining lifecycle, execution, and viewer visibility', () => {
    const session = baseSession('s1');
    const snap = lifecycle('ready');
    const model = selectSessionState({
      session,
      lifecycle: snap,
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      holdCount: 0,
      hasLiveViewer: false,
      hasChildSessions: false,
    });
    expect(model).toEqual({
      sessionId: 's1',
      lifecycleState: 'ready',
      lifecycleSince: snap.since,
      attemptId: 2,
      execution: 'idle',
      phase: 'idle',
      viewerVisibility: 'none',
      holdCount: 0,
      hasActiveLease: false,
      hasLiveViewer: false,
      pendingMessageCount: 0,
      pendingApprovalCount: 0,
      pendingAskCount: 0,
      awaitingInput: false,
      backgroundWorkActive: false,
      backgroundBusy: false,
      hasChildSessions: false,
      isAssistant: false,
      canReleaseAssistant: true,
      idleSinceMs: NOW - 15 * 60_000,
      idleAgeMs: 15 * 60_000,
      eligibleForIdleRelease: true,
      releaseBlockers: [],
    });
  });

  it('blocks release when lifecycle is provided and not ready, while allowing unknown lifecycle', () => {
    for (const state of [
      'dormant',
      'opening',
      'waiting_profile',
      'waiting_provider',
      'waiting_plugin',
      'stopping',
      'failed',
      'paused',
      'removed',
    ] as const) {
      const model = selectSessionState({
        session: baseSession('s1'),
        lifecycle: lifecycle(state),
        now: NOW,
        idleAfterMs: TEN_MINUTES_MS,
      });
      expect(model.lifecycleState).toBe(state);
      expect(model.eligibleForIdleRelease).toBe(false);
      expect(model.releaseBlockers).toContain('lifecycle_not_ready');
    }

    const unknown = selectSessionState({
      session: baseSession('s1'),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(unknown.lifecycleState).toBe('unknown');
    expect(unknown.eligibleForIdleRelease).toBe(true);
  });

  it('classifies execution state and blockers for running, awaiting input, approvals, asks, and background work', () => {
    const running = selectSessionState({
      session: baseSession('turn', { phase: 'turn' }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(running.execution).toBe('running');
    expect(running.releaseBlockers).toContain('not_idle');

    const awaiting = selectSessionState({
      session: baseSession('ask', {
        awaitingInput: true,
        pendingApprovalCount: 2,
        pendingAsks: { ui: 1, ignored: 0, neg: -1 },
      }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(awaiting.execution).toBe('awaiting_input');
    expect(awaiting.pendingApprovalCount).toBe(2);
    expect(awaiting.pendingAskCount).toBe(1);
    expect(awaiting.releaseBlockers).toEqual(
      expect.arrayContaining(['awaiting_input', 'pending_approvals', 'pending_asks']),
    );

    const bgAuthoritative = selectSessionState({
      session: baseSession('bg', { backgroundWorkActive: true }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      backgroundBusy: false,
    });
    expect(bgAuthoritative.execution).toBe('background_busy');
    expect(bgAuthoritative.backgroundBusy).toBe(true);
    expect(bgAuthoritative.releaseBlockers).toContain('background_busy');

    const bgFallback = selectSessionState({
      session: baseSession('bg2', { backgroundWorkActive: null }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      backgroundBusy: true,
    });
    expect(bgFallback.execution).toBe('background_busy');
    expect(bgFallback.releaseBlockers).toContain('background_busy');

    const unknownPhase = selectSessionState({
      session: baseSession('unk', { phase: undefined }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(unknownPhase.execution).toBe('unknown');
    expect(unknownPhase.releaseBlockers).toContain('not_idle');

    const durablePending = selectSessionState({
      session: baseSession('dur', { pendingApprovalCount: 1, awaitingInput: false }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      pendingApprovalsDurable: true,
    });
    expect(durablePending.eligibleForIdleRelease).toBe(true);
    expect(durablePending.releaseBlockers).not.toContain('pending_approvals');

    const unverifiedPending = selectSessionState({
      session: baseSession('unv', { pendingApprovalCount: 1, awaitingInput: false }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      pendingApprovalsDurable: false,
    });
    expect(unverifiedPending.eligibleForIdleRelease).toBe(false);
    expect(unverifiedPending.releaseBlockers).toContain('pending_approvals');

    const unknownPending = selectSessionState({
      session: baseSession('unkp', { pendingApprovalCount: 1, awaitingInput: false }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(unknownPending.eligibleForIdleRelease).toBe(false);
    expect(unknownPending.releaseBlockers).toContain('pending_approvals');
  });

  it('distinguishes viewer visibility, hold counts, and active leases', () => {
    const visible = selectSessionState({
      session: baseSession('v'),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      hasLiveViewer: true,
      holdCount: 1,
    });
    expect(visible.viewerVisibility).toBe('visible');
    expect(visible.releaseBlockers).toEqual(expect.arrayContaining(['viewer_visible', 'active_lease']));

    const held = selectSessionState({
      session: baseSession('h'),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      holdCount: 2,
    });
    expect(held.viewerVisibility).toBe('held');
    expect(held.hasActiveLease).toBe(true);
    expect(held.releaseBlockers).toContain('active_lease');
    expect(held.releaseBlockers).not.toContain('viewer_visible');
  });

  it('does not mutate inputs and falls back to phaseSince for idle age', () => {
    const session = Object.freeze(
      baseSession('frozen', {
        lastSettledAt: undefined,
        phaseSince: new Date(NOW - 12 * 60_000).toISOString(),
      }),
    );
    const snap = Object.freeze(lifecycle('ready', 'frozen'));
    const model = selectSessionState({
      session,
      lifecycle: snap,
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(model.idleAgeMs).toBe(12 * 60_000);
    expect(model.eligibleForIdleRelease).toBe(true);

    const noTimestamp = selectSessionState({
      session: baseSession('notime', { lastSettledAt: undefined, phaseSince: undefined }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
    });
    expect(noTimestamp.idleSinceMs).toBeUndefined();
    expect(noTimestamp.releaseBlockers).toContain('missing_idle_timestamp');
  });

  it('checks assistant settlement and routability blockers', () => {
    const missingSettled = selectSessionState({
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      session: baseSession('a1', {
        bot: {},
        lastSettledAt: undefined,
        phaseSince: new Date(NOW - 15 * 60_000).toISOString(),
      }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      canReleaseAssistant: true,
    });
    expect(missingSettled.isAssistant).toBe(true);
    expect(missingSettled.releaseBlockers).toContain('assistant_missing_settled_at');

    const unroutable = selectSessionState({
      // po-assistant-terminology: ignore - `bot` is the fenced legacy wire field name
      session: baseSession('a2', { bot: {} }),
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      canReleaseAssistant: false,
    });
    expect(unroutable.releaseBlockers).toContain('assistant_not_releasable');
  });
});

describe('selectSessionStates and idleRelease integration', () => {
  it('blocks parent sessions with live children and short-circuits unnecessary callbacks', () => {
    const backgroundBusy = vi.fn(() => false);
    const canReleaseAssistant = vi.fn(() => true);
    const parent = baseSession('parent');
    const child = baseSession('child', { parentSessionId: 'parent' });
    const bgUnknown = baseSession('unknown', { backgroundWorkActive: null });
    const states = selectSessionStates({
      sessions: [parent, child, bgUnknown],
      now: NOW,
      idleAfterMs: TEN_MINUTES_MS,
      backgroundBusy,
      canReleaseAssistant,
    });

    expect(states[0]?.hasChildSessions).toBe(true);
    expect(states[0]?.eligibleForIdleRelease).toBe(false);
    expect(states[0]?.releaseBlockers).toContain('has_children');
    expect(states[1]?.hasChildSessions).toBe(false);
    expect(states[1]?.eligibleForIdleRelease).toBe(true);
    expect(backgroundBusy).toHaveBeenCalledTimes(1);
    expect(backgroundBusy).toHaveBeenCalledWith('unknown');
    expect(canReleaseAssistant).not.toHaveBeenCalled();
  });

  it('skips non-ready, viewed, and parent sessions during idleRelease sweeps', async () => {
    const sessions: SessionStateSource[] = [
      baseSession('eligible'),
      baseSession('opening'),
      baseSession('viewed'),
      baseSession('parent'),
      baseSession('child', { parentSessionId: 'parent' }),
    ];
    const release = vi.fn(async (_id: string) => true);
    const idle = createIdleRelease({
      sessions: () => sessions,
      lifecycle: (id) => lifecycle(id === 'opening' ? 'opening' : 'ready', id),
      hasLiveViewer: (id) => id === 'viewed',
      backgroundBusy: () => false,
      release,
      onError: vi.fn(),
      now: () => NOW,
    });
    await idle.sweep();
    idle.dispose();

    expect(release.mock.calls.map(([id]) => id)).toEqual(['eligible', 'child']);
    expect(
      idleReleaseCandidate(
        baseSession('viewed'),
        NOW,
        TEN_MINUTES_MS,
        () => false,
        undefined,
        undefined,
        lifecycle('ready', 'viewed'),
        () => true,
      ),
    ).toBe(false);
  });

  it('isolates per-session selector failures and still releases later eligible sessions', async () => {
    const boom = new Error('selector failed');
    const sessions: SessionStateSource[] = [baseSession('failing'), baseSession('eligible')];
    const release = vi.fn(async (_id: string) => true);
    const onError = vi.fn();
    const idle = createIdleRelease({
      sessions: () => sessions,
      lifecycle: (id) => {
        if (id === 'failing') throw boom;
        return lifecycle('ready', id);
      },
      backgroundBusy: () => false,
      release,
      onError,
      now: () => NOW,
    });
    await idle.sweep();
    idle.dispose();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('failing', boom);
    expect(release.mock.calls.map(([id]) => id)).toEqual(['eligible']);
  });

  it('evaluates later sessions fresh after awaiting an earlier release', async () => {
    const sessions: SessionStateSource[] = [baseSession('first'), baseSession('second')];
    let secondViewed = false;
    const release = vi.fn(async (id: string) => {
      if (id === 'first') secondViewed = true;
      return true;
    });
    const onError = vi.fn();
    const idle = createIdleRelease({
      sessions: () => sessions,
      lifecycle: (id) => lifecycle('ready', id),
      hasLiveViewer: (id) => id === 'second' && secondViewed,
      backgroundBusy: () => false,
      release,
      onError,
      now: () => NOW,
    });
    await idle.sweep();
    idle.dispose();

    expect(onError).not.toHaveBeenCalled();
    expect(release.mock.calls.map(([id]) => id)).toEqual(['first']);
  });
  it('reports a failed session listing and retries on the next tick', async () => {
    vi.useFakeTimers();
    const failure = new Error('listing failed');
    const onError = vi.fn();
    const sessions = vi
      .fn(() => [])
      .mockImplementationOnce(() => {
        throw failure;
      });
    const idle = createIdleRelease({
      sessions,
      intervalMs: 10,
      backgroundBusy: () => false,
      release: async () => true,
      onError,
    });
    try {
      await vi.advanceTimersByTimeAsync(20);
      expect(onError).toHaveBeenCalledWith('<sweep>', failure);
      expect(onError).toHaveBeenCalledTimes(1);
      expect(sessions).toHaveBeenCalledTimes(2);
    } finally {
      idle.dispose();
      vi.useRealTimers();
    }
  });
});
