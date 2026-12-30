import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import {
  autostopRelease,
  createIdleRelease,
  idleReleaseCandidate,
  releasedAssistant,
  type IdleReleaseSession,
} from '../../src/builders/server/idleRelease';
import { disposeSession, waitForSessionShutdown } from '../../src/builders/server/shutdown';

const NOW = Date.parse('2026-01-01T01:00:00.000Z');

it('changes idle retention on each sweep without releasing held sessions', async () => {
  let age = 3600000;
  const release = vi.fn(async (_id: string) => true);
  const idle = createIdleRelease({
    sessions: () => [settled('free', 15), settled('held', 15)],
    now: () => NOW,
    idleAfterMs: () => age,
    hasActiveLease: (id) => id === 'held',
    backgroundBusy: () => false,
    release,
    onError: vi.fn(),
  });
  try {
    await idle.sweep();
    expect(release).not.toHaveBeenCalled();
    age = 60000;
    await idle.sweep();
    expect(release.mock.calls).toEqual([['free']]);
  } finally {
    idle.dispose();
  }
});
const settled = (id: string, minutesAgo: number, extra: Partial<IdleReleaseSession> = {}): IdleReleaseSession => ({
  id,
  phase: 'idle',
  lastSettledAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
  backgroundWorkActive: false,
  ...extra,
});

function setup(sessions: IdleReleaseSession[], options: { busy?: boolean; afterMs?: number } = {}) {
  const release = vi.fn(async (id: string) => {
    if (id === 'throws') throw new Error('boom');
    return true;
  });
  const onError = vi.fn();
  const idle = createIdleRelease({
    sessions: () => sessions,
    backgroundBusy: () => options.busy ?? false,
    release,
    onError,
    now: () => NOW,
    ...(options.afterMs === undefined ? {} : { afterMs: options.afterMs }),
  });
  return { idle, release, onError };
}

describe('createIdleRelease', () => {
  it('only skips eager recovery for a matching standalone assistant checkpoint', () => {
    const record = {
      sessionId: 'idle',
      workspaceId: 'workspace',
      name: 'Idle',
      createdAt: new Date(NOW).toISOString(),
      cwd: '/repo',
      bot: {},
      botRevision: 3,
      idleAssistantRevision: 3,
    };
    expect(releasedAssistant(record)).toBe(true);
    expect(releasedAssistant({ ...record, botRevision: 4 })).toBe(false);
    expect(releasedAssistant({ ...record, groups: ['team'] })).toBe(false);
    expect(releasedAssistant({ ...record, parentSessionId: 'parent' })).toBe(false);
    const session = settled('idle', 11, { bot: {} });
    expect(idleReleaseCandidate(session, NOW, 600000, () => false)).toBe(false);
    expect(
      idleReleaseCandidate(
        session,
        NOW,
        600000,
        () => false,
        () => true,
      ),
    ).toBe(true);
    expect(
      idleReleaseCandidate(
        { ...session, lastSettledAt: undefined },
        NOW,
        600000,
        () => false,
        () => true,
      ),
    ).toBe(false);
  });

  it('rechecks assistant ownership and holds at the runtime admission fence', async () => {
    const closeSession = vi.fn(async () => {});
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      waitForSessionShutdown,
    });
    let eligible = true;
    let changeOwner = true;
    const sweep = () => hub.dehydrateIfIdle!('idle', 'sweep', () => eligible);
    try {
      hub.register({
        ...settled('idle', 11),
        bot: {},
        name: 'Idle',
        cwd: '/repo',
        createdAt: new Date(NOW).toISOString(),
        host: {
          runtime: { exited: new Promise(() => {}), readSessionMetadata: async () => ({}) },
          onPresentationFrame: () => () => {},
          runIfIdle: async (action: () => void) => {
            if (changeOwner) eligible = false;
            action();
            return true;
          },
        } as never,
      });
      expect(await hub.dehydrateIfIdle!('idle', 'sweep')).toBe(false);
      expect(await sweep()).toBe(false);
      changeOwner = false;
      eligible = true;
      const release = hub.acquireSessionHold!('idle');
      expect(await sweep()).toBe(false);
      release();
      expect(closeSession).not.toHaveBeenCalled();
      expect(await sweep()).toBe(true);
      expect(hub.lifecycle.snapshot('idle')?.state).toBe('dormant');
    } finally {
      await hub.close();
    }
  });
  it('skips the sweep after a viewer drops and completes slow cleanup on the next tick', async () => {
    vi.useFakeTimers({ now: NOW });
    const notice = vi.fn();
    const phase = () => new Promise<void>((resolve) => setTimeout(resolve, 1_500));
    const closeSession = vi.fn(() => disposeSession('old', phase, phase, phase, notice));
    const hub = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession } as never,
      waitForSessionShutdown,
    });
    const idle = createIdleRelease({
      sessions: () => hub.snapshot(),
      backgroundBusy: () => false,
      release: (id) => hub.dehydrateIfIdle!(id, 'sweep'),
      onError: notice,
    });
    try {
      hub.register({
        ...settled('old', 11),
        name: 'Old',
        cwd: '/repo',
        createdAt: new Date(NOW - 660_000).toISOString(),
        host: {
          runtime: { exited: new Promise(() => {}), readSessionMetadata: async () => ({}) },
          onPresentationFrame: () => () => {},
          runIfIdle: async (action: () => void) => {
            action();
            return true;
          },
        } as never,
      });
      const disconnect = hub.acquireSessionHold!('old', 'viewer');
      await vi.advanceTimersByTimeAsync(59_999);
      disconnect();
      await vi.advanceTimersByTimeAsync(1);
      expect(closeSession).not.toHaveBeenCalled();
      expect(hub.lifecycle.snapshot('old')?.state).toBe('ready');
      await vi.advanceTimersByTimeAsync(62_001);
      expect(hub.lifecycle.snapshot('old')?.state).toBe('stopping');
      await vi.advanceTimersByTimeAsync(2_499);
      expect(hub.lifecycle.snapshot('old')?.state).toBe('dormant');
      expect(closeSession).toHaveBeenCalledOnce();
      expect(notice).not.toHaveBeenCalled();
    } finally {
      idle.dispose();
      vi.useRealTimers();
      await hub.close();
    }
  });

  it('releases only sessions settled past the idle window with nothing running', async () => {
    const { idle, release } = setup([
      settled('old', 11),
      settled('fresh', 2),
      settled('bot', 30, { bot: { kind: 'calendar' } as never }),
      settled('turn', 30, { phase: 'turn' }),
      settled('queued', 30, { pendingMessageCount: 1 }),
      settled('working', 30, { backgroundWorkActive: true }),
    ]);
    await idle.sweep();
    idle.dispose();
    expect(release.mock.calls.map(([id]) => id)).toEqual(['old']);
  });

  it('falls back to the background-work check when the hub does not know', async () => {
    const busy = setup([settled('unknown', 30, { backgroundWorkActive: null })], { busy: true });
    await busy.idle.sweep();
    busy.idle.dispose();
    expect(busy.release).not.toHaveBeenCalled();
    const free = setup([settled('unknown', 30, { backgroundWorkActive: undefined })], { busy: false });
    await free.idle.sweep();
    free.idle.dispose();
    expect(free.release).toHaveBeenCalledWith('unknown');
  });

  it('keeps sweeping after one release throws', async () => {
    const { idle, release, onError } = setup([settled('throws', 30), settled('next', 30)]);
    await idle.sweep();
    idle.dispose();
    expect(onError).toHaveBeenCalledWith('throws', expect.any(Error));
    expect(release).toHaveBeenCalledWith('next');
  });

  it('does nothing when the idle window is 0', async () => {
    const { idle, release } = setup([settled('old', 60)], { afterMs: 0 });
    await idle.sweep();
    idle.dispose();
    expect(release).not.toHaveBeenCalled();
  });

  it('skips sessions holding an active execution lease and releases once cleared', async () => {
    const session = settled('leased', 30);
    expect(
      idleReleaseCandidate(
        session,
        NOW,
        600000,
        () => false,
        undefined,
        () => true,
      ),
    ).toBe(false);
    expect(
      idleReleaseCandidate(
        session,
        NOW,
        600000,
        () => false,
        undefined,
        () => false,
      ),
    ).toBe(true);

    let leased = true;
    const release = vi.fn(async () => true);
    const idle = createIdleRelease({
      sessions: () => [session],
      backgroundBusy: () => false,
      hasActiveLease: () => leased,
      release,
      onError: vi.fn(),
      now: () => NOW,
    });
    await idle.sweep();
    expect(release).not.toHaveBeenCalled();
    leased = false;
    await idle.sweep();
    idle.dispose();
    expect(release).toHaveBeenCalledWith('leased');
  });

  it('stops releasing remaining sessions if disposed during a sweep', async () => {
    const released: string[] = [];
    const idle = createIdleRelease({
      sessions: () => [settled('first', 30), settled('second', 30)],
      backgroundBusy: () => false,
      release: async (id) => {
        released.push(id);
        idle.dispose();
        return true;
      },
      onError: vi.fn(),
      now: () => NOW,
    });
    await idle.sweep();
    expect(released).toEqual(['first']);
  });

  it('releases sessions with verified durable pending approvals while blocking unverified and awaitingInput sessions', async () => {
    const released: string[] = [];
    const idle = createIdleRelease({
      sessions: () => [
        settled('durable', 30, { pendingApprovalCount: 1, awaitingInput: false }),
        settled('unverified', 30, { pendingApprovalCount: 1, awaitingInput: false }),
        settled('awaiting', 30, { pendingApprovalCount: 1, awaitingInput: true }),
        settled('not-ready', 30, { pendingApprovalCount: 1, awaitingInput: false }),
      ],
      lifecycle: (id) => ({
        sessionId: id,
        state: id === 'not-ready' ? 'opening' : 'ready',
        since: new Date(NOW).toISOString(),
        attemptId: 1,
      }),
      backgroundBusy: () => false,
      pendingApprovalsDurable: (id) => id === 'durable' || id === 'awaiting' || id === 'not-ready',
      release: async (id) => {
        released.push(id);
        return true;
      },
      onError: vi.fn(),
      now: () => NOW,
    });
    await idle.sweep();
    idle.dispose();
    expect(released).toEqual(['durable']);
  });
});

describe('autostopRelease', () => {
  it('releases through the hub and reports a failed release', async () => {
    const release = vi.fn(async () => {
      throw new Error('boom');
    });
    const onError = vi.fn();
    autostopRelease('s1', release, onError)();
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith(expect.any(Error)));
    expect(release).toHaveBeenCalledWith('s1');
  });
});
