import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowLaunchService } from '@agimon-ai/po-core/workflow';
import { describe, expect, it, vi } from 'vitest';

import { CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE } from '../../../src/constants/calendar';
import type { PoLoopLaunchersService } from '../../../src/schemas/loopLaunchers';
import { createCalendarDispatcher } from '../../../src/services/calendarDispatcher';
import { createCalendarExecutors, createCalendarSessionExecutor } from '../../../src/services/calendarExecutor';
import { createCalendarLauncher } from '../../../src/services/calendarLauncher';
import { eventInput, fixtureStore } from './calendarTestSupport';

function sessionsFixture() {
  let live = true;
  let idle = true;
  let pending = false;
  let asleep = false;
  const service: PoHubSessionService = {
    create: vi.fn(async () => {
      live = true;
      return { sessionId: 'new-session', workspaceId: 'ws', cwd: '/ws' };
    }),
    close: vi.fn(async () => undefined),
    isLive: vi.fn(() => live),
    scopes: vi.fn(() => (live ? [{ sessionId: 'session', workspaceId: 'ws', cwd: '/ws' }] : [])),
    dormant: vi.fn(() => (asleep ? [{ sessionId: 'session', workspaceId: 'ws', name: 'Session' }] : [])),
    revive: vi.fn(async () => {
      live = true;
    }),
    prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    release: vi.fn(async () => {
      live = false;
    }),
    readExecutionState: vi.fn(async () => ({ isIdle: idle, hasPendingMessages: pending })),
  };
  return {
    service,
    setLive: (value: boolean) => {
      live = value;
    },
    setIdle: (value: boolean) => {
      idle = value;
    },
    setPending: (value: boolean) => {
      pending = value;
    },
    setAsleep: (value: boolean) => {
      asleep = value;
    },
  };
}

describe('calendar dispatcher', () => {
  it('admits live idle work once and does not sleep an already-live target', async () => {
    const { store, now } = await fixtureStore();
    const { service } = sessionsFixture();
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: service,
      });
      await Promise.all([
        dispatcher.dispatch(claim.event, claim.occurrence),
        dispatcher.dispatch(claim.event, claim.occurrence),
      ]);
      expect(service.prompt).toHaveBeenCalledTimes(1);
      expect(service.release).not.toHaveBeenCalled();
      expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('succeeded');
    } finally {
      await store.close();
    }
  });

  it.each([CALENDAR_ASSISTANT_FALLBACK_SOURCE, CALENDAR_ASSISTANT_ROUTINE_SOURCE])(
    'retires $externalId before reviving, prompting or forwarding a dormant target',
    async (source) => {
      const { store, now } = await fixtureStore();
      const sessions = sessionsFixture();
      sessions.setLive(false);
      sessions.setAsleep(true);
      const dispatch = vi.fn();
      try {
        const { event } = await store.writeSourced(eventInput(), source, 'create');
        const claim = (await store.claim(event.id, now()))!;
        // A retired source must not escape the guard through cross-host forwarding either.
        claim.event.target.hostId = 'other-host';
        const dispatcher = createCalendarDispatcher({
          executors: createCalendarExecutors(),
          store,
          onError: vi.fn(),
          sessions: sessions.service,
          outbox: { dispatch } as unknown as NonNullable<Parameters<typeof createCalendarDispatcher>[0]['outbox']>,
        });
        await dispatcher.dispatch(claim.event, claim.occurrence);
        expect(sessions.service.revive).not.toHaveBeenCalled();
        expect(sessions.service.prompt).not.toHaveBeenCalled();
        expect(dispatch).not.toHaveBeenCalled();
        expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({
          state: 'skipped',
          error: 'retired-wake-source',
        });
      } finally {
        await store.close();
      }
    },
  );
  it('waits for idle with no pending messages and skips ticks while the first waits', async () => {
    const { store, now, setNow } = await fixtureStore();
    const sessions = sessionsFixture();
    try {
      const event = await store.create(eventInput());
      sessions.setIdle(false);
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: sessions.service,
      });
      const first = (await store.claim(event.id, now()))!;
      await dispatcher.dispatch(first.event, first.occurrence);
      setNow(now() + 30000);
      const second = (await store.claim(event.id, now()))!;
      expect(second.occurrence).toMatchObject({ state: 'skipped', error: 'busy' });
      sessions.setIdle(true);
      sessions.setPending(true);
      await dispatcher.drain();
      expect(sessions.service.prompt).not.toHaveBeenCalled();
      sessions.setPending(false);
      await dispatcher.drain();
      expect(sessions.service.prompt).toHaveBeenCalledTimes(1);
      expect((await store.getOccurrence(first.occurrence.id))?.state).toBe('succeeded');
    } finally {
      await store.close();
    }
  });
  it('wakes a dormant target then delivers and guardedly sleeps it again', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    sessions.setAsleep(true);
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: sessions.service,
      });
      await dispatcher.dispatch(claim.event, claim.occurrence);
      expect(sessions.service.revive).toHaveBeenCalledWith('session', { automatic: true });
      expect(sessions.service.prompt).toHaveBeenCalledWith('session', event.prompt);
      expect(sessions.service.release).toHaveBeenCalledWith('session', { onlyIfIdle: true });
    } finally {
      await store.close();
    }
  });
  it.each(['paused', 'not_found'] as const)('stops dispatch when automatic revival returns %s', async (result) => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    sessions.setAsleep(true);
    vi.mocked(sessions.service.revive!).mockImplementationOnce(async () => {
      sessions.setLive(true); // A concurrent launch does not grant this dispatch permission.
      return result;
    });
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        sessions: sessions.service,
        onError: vi.fn(),
      });
      await dispatcher.dispatch(claim.event, claim.occurrence);
      expect(sessions.service.readExecutionState).not.toHaveBeenCalled();
      expect(sessions.service.prompt).not.toHaveBeenCalled();
      expect(sessions.service.release).not.toHaveBeenCalled();
      expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe(result === 'paused' ? 'failed' : 'blocked');
    } finally {
      await store.close();
    }
  });
  it('blocks a gone target and pauses the event', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      await createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: sessions.service,
      }).dispatch(claim.event, claim.occurrence);
      expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('blocked');
      expect(await store.get(event.id)).toMatchObject({ status: 'paused', pauseReason: 'target-missing' });
      expect(sessions.service.prompt).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });
  it.each([false, true])('creates a calendar session and preserves human pending work=%s', async (humanWork) => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.service.prompt = vi.fn(async () => {
      sessions.setPending(humanWork);
      return { settled: Promise.resolve() };
    });
    try {
      const event = await store.create(eventInput({ target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' } }));
      const claim = (await store.claim(event.id, now()))!;
      await createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: sessions.service,
      }).dispatch(claim.event, claim.occurrence);
      expect(sessions.service.create).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceId: 'ws', sessionProvenance: 'calendar', interaction: 'unattended' }),
      );
      expect(sessions.service.release).toHaveBeenCalledTimes(humanWork ? 0 : 1);
      expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({
        state: 'succeeded',
        sessionId: 'new-session',
      });
    } finally {
      await store.close();
    }
  });
  it('refuses a dormant target in another workspace before wake', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    sessions.setAsleep(true);
    try {
      const event = await store.create(eventInput({ owner: { level: 'workspace', workspaceId: 'other-ws' } }));
      const claim = (await store.claim(event.id, now()))!;
      await createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        sessions: sessions.service,
        onError: vi.fn(),
      }).dispatch(claim.event, claim.occurrence);
      expect(sessions.service.revive).not.toHaveBeenCalled();
      expect(sessions.service.prompt).not.toHaveBeenCalled();
      expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('blocked');
    } finally {
      await store.close();
    }
  });
  it('retains wake ownership while a busy tick is skipped, then sleeps after delivery', async () => {
    const { store, now, setNow } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    sessions.setAsleep(true);
    sessions.setIdle(false);
    try {
      const event = await store.create(eventInput());
      const first = (await store.claim(event.id, now()))!;
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        sessions: sessions.service,
        onError: vi.fn(),
      });
      await dispatcher.dispatch(first.event, first.occurrence);
      expect(sessions.service.release).not.toHaveBeenCalled();
      setNow(now() + 30000);
      const second = (await store.claim(event.id, now()))!;
      sessions.setIdle(true);
      expect(second.occurrence.state).toBe('skipped');
      await dispatcher.drain();
      expect(sessions.service.prompt).toHaveBeenCalledTimes(1);
      expect(sessions.service.release).toHaveBeenCalledTimes(1);
    } finally {
      await store.close();
    }
  });
  it('leaves delivery interrupted on disposal rather than writing after the store closes', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    let admitted!: () => void;
    const admission = new Promise<void>((resolve) => {
      admitted = resolve;
    });
    sessions.service.prompt = vi.fn(async () => {
      admitted();
      return { settled };
    });
    const event = await store.create(eventInput());
    const claim = (await store.claim(event.id, now()))!;
    const dispatcher = createCalendarDispatcher({
      executors: createCalendarExecutors(),
      store,
      sessions: sessions.service,
      onError: vi.fn(),
    });
    const delivery = dispatcher.dispatch(claim.event, claim.occurrence);
    await admission;
    dispatcher.dispose();
    expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('running');
    await store.close();
    settle();
    await expect(delivery).resolves.toBeUndefined();
  });
  it('fences before prompt, records faults, never retries interrupted work', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      sessions.service.prompt = vi.fn(async () => {
        expect((await store.getOccurrence(claim.occurrence.id))?.state).toBe('running');
        throw new Error('admission fault');
      });
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        onError: vi.fn(),
        sessions: sessions.service,
      });
      await dispatcher.dispatch(claim.event, claim.occurrence);
      await dispatcher.dispatch(claim.event, claim.occurrence);
      expect(sessions.service.prompt).toHaveBeenCalledTimes(1);
      expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({
        state: 'failed',
        error: 'admission fault',
      });
    } finally {
      await store.close();
    }
  });
  it.each(['cancel', 'edit'] as const)('does not resurrect work changed during revival: %s', async (change) => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    sessions.setLive(false);
    sessions.setAsleep(true);
    try {
      const event = await store.create(eventInput());
      const claim = (await store.claim(event.id, now()))!;
      sessions.service.revive = vi.fn(async () => {
        await store.update(event.id, change === 'cancel' ? { status: 'cancelled' } : { prompt: 'Updated prompt' });
        sessions.setLive(true);
        sessions.setIdle(false);
      });
      const dispatcher = createCalendarDispatcher({
        executors: createCalendarExecutors(),
        store,
        sessions: sessions.service,
        onError: vi.fn(),
      });
      await dispatcher.dispatch(claim.event, claim.occurrence);
      sessions.setIdle(true);
      await dispatcher.drain();
      expect(sessions.service.prompt).not.toHaveBeenCalled();
      expect(dispatcher.hasPending()).toBe(false);
      expect(await store.getOccurrence(claim.occurrence.id)).toMatchObject({
        state: 'skipped',
        error: 'event-changed',
      });
    } finally {
      await store.close();
    }
  });
  it('runs workflow and action fires through the session executor and records their results', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    const executors = createCalendarExecutors();
    const launch = vi.fn(async () => ({
      runId: 'run-1',
      ownerSessionId: 'session',
      runKey: 'key-1',
      registryWorkspace: '/repo',
    }));
    const runOnce = vi.fn(async () => ({ summary: 'Synced 3 cards' }));
    executors.register(
      'new-session',
      createCalendarSessionExecutor({
        sessionId: 'new-session',
        store,
        launchers: { runOnce } as unknown as PoLoopLaunchersService,
        workflows: () => ({ launch }) as unknown as PoWorkflowLaunchService,
        modes: () => [],
      }),
    );
    const dispatcher = createCalendarDispatcher({ executors, store, onError: vi.fn(), sessions: sessions.service });
    try {
      const { prompt: _prompt, ...base } = eventInput({
        target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
      });
      const workflow = await store.create({ ...base, workflow: { key: 'release', inputs: { tag: 'v1' } } });
      const action = await store.create({ ...base, action: { launcherId: 'agiflow.sync', input: { board: 'main' } } });
      for (const event of [workflow, action]) {
        const claim = (await store.claim(event.id, now()))!;
        await dispatcher.dispatch(claim.event, claim.occurrence);
      }
      expect(launch).toHaveBeenCalledWith({ source: 'repo', key: 'release' }, { inputs: { tag: 'v1' } });
      expect(runOnce).toHaveBeenCalledWith(
        'agiflow.sync',
        { board: 'main' },
        expect.objectContaining({ eventId: action.id }),
      );
      expect(sessions.service.prompt).not.toHaveBeenCalled();
      expect((await store.history(workflow.id))[0]).toMatchObject({
        state: 'succeeded',
        workflowRun: { runId: 'run-1' },
      });
      expect((await store.history(action.id))[0]).toMatchObject({ state: 'succeeded', summary: 'Synced 3 cards' });
    } finally {
      await store.close();
    }
  });
  it('fails a workflow fire when the target session never mounts Calendar', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    const dispatcher = createCalendarDispatcher({
      executors: createCalendarExecutors(),
      executorWaitMs: 0,
      store,
      onError: vi.fn(),
      sessions: sessions.service,
    });
    try {
      const { prompt: _prompt, ...base } = eventInput({
        target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
      });
      const event = await store.create({ ...base, workflow: { key: 'release' } });
      const claim = (await store.claim(event.id, now()))!;
      await dispatcher.dispatch(claim.event, claim.occurrence);
      expect((await store.history(event.id))[0]).toMatchObject({
        state: 'failed',
        error: 'The target session does not include the calendar layer.',
      });
    } finally {
      await store.close();
    }
  });
  it('nests a new session under its dormant creator only for an event homed on this host, without waking it', async () => {
    const { store, now } = await fixtureStore();
    const sessions = sessionsFixture();
    const resolveCreator = vi.fn(async () => ({ sessionId: 'creator', live: false, match: 'creator' as const }));
    const service = { ...sessions.service, resolveCreator, scopes: () => [] } as PoHubSessionService;
    try {
      const event = await store.create(
        eventInput({
          target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
          createdBy: { hostId: store.hostId, workspaceId: 'ws', sessionId: 'creator' },
        }),
      );
      const launched = async (hostId: string, current = event) => {
        const dispatcher = createCalendarDispatcher({
          executors: createCalendarExecutors(),
          store,
          onError: vi.fn(),
          sessions: service,
          launcher: createCalendarLauncher({
            sessions: service,
            hostId: () => hostId,
            validateCwd: async () => undefined,
          }),
          hostId: () => hostId,
        });
        const claim = (await store.claim(current.id, now()))!;
        await dispatcher.dispatch(claim.event, claim.occurrence);
      };
      await launched('someone-else');
      expect(resolveCreator).not.toHaveBeenCalled();
      expect(service.create).toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: 'ws' }));
      const homed = await store.create(
        eventInput({
          target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
          createdBy: { hostId: store.hostId, workspaceId: 'ws', sessionId: 'creator' },
        }),
      );
      await launched(homed.homeHostId, homed);
      expect(service.create).toHaveBeenLastCalledWith(expect.objectContaining({ parentSessionId: 'creator' }));
      expect(service.create).not.toHaveBeenLastCalledWith(expect.objectContaining({ workspaceId: expect.anything() }));
      expect(service.revive).not.toHaveBeenCalled();
    } finally {
      await store.close();
    }
  });
});
