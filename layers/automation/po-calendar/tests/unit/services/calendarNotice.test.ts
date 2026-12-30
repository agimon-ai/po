import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowOutcomeService } from '@agimon-ai/po-core/workflow';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createCalendarDispatcher } from '../../../src/services/calendarDispatcher';
import { createCalendarExecutors } from '../../../src/services/calendarExecutor';
import { createCalendarLauncher } from '../../../src/services/calendarLauncher';
import { createCalendarNotices } from '../../../src/services/calendarNotice';
import type { CalendarNoticeSink } from '../../../src/services/calendarNotice/type';
import { eventInput, fixtureStore } from './calendarTestSupport';

const run = {
  runId: 'run-1',
  ownerSessionId: 'new-session',
  runKey: 'k',
  registryWorkspace: 'ws',
};
function hub(options: { creator?: 'live' | 'dormant' | 'gone'; workspace?: string } = {}) {
  let creator = options.creator ?? 'live';
  const workspace = options.workspace ?? 'ws';
  const service = {
    create: vi.fn(async () => ({
      sessionId: 'new-session',
      workspaceId: 'ws',
      cwd: '/ws',
    })),
    close: vi.fn(async () => undefined),
    isLive: vi.fn(() => true),
    scopes: vi.fn(() => (creator === 'live' ? [{ sessionId: 'creator', workspaceId: workspace, cwd: '/ws' }] : [])),
    dormant: vi.fn(() =>
      creator === 'dormant' ? [{ sessionId: 'creator', workspaceId: workspace, name: 'Creator' }] : [],
    ),
    revive: vi.fn(async () => undefined),
    prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    release: vi.fn(async () => undefined),
    readExecutionState: vi.fn(async () => ({
      isIdle: true,
      hasPendingMessages: false,
    })),
    resolveCreator: vi.fn(async () =>
      creator === 'gone'
        ? undefined
        : {
            sessionId: 'creator',
            live: creator === 'live',
            match: 'creator' as const,
          },
    ),
  } as unknown as PoHubSessionService;
  return { service, set: (value: typeof creator) => (creator = value) };
}
const sink = () => {
  const admit = vi.fn<CalendarNoticeSink['admit']>(async () => undefined);
  return { sink: { admit } as CalendarNoticeSink, admit };
};

async function setup(
  event: Partial<Parameters<typeof eventInput>[0]> = {},
  hubOptions?: Parameters<typeof hub>[0],
  childReports?: () => { reportFromHost: ReturnType<typeof vi.fn> } | undefined,
) {
  const { store, now } = await fixtureStore();
  const sessions = hub(hubOptions);
  const onError = vi.fn();
  const notices = createCalendarNotices({
    run: (program, signal) => Effect.runPromise(program, { signal }),
    store,
    sessions: sessions.service,
    onError,
    pollMs: 20,
    ...(childReports ? { childReports: childReports as never } : {}),
  });
  const dispatcher = createCalendarDispatcher({
    executors: createCalendarExecutors(),
    store,
    onError,
    sessions: sessions.service,
    launcher: createCalendarLauncher({
      sessions: sessions.service,
      hostId: () => store.hostId,
      validateCwd: async () => undefined,
    }),
    hostId: () => store.hostId,
    onNotice: () => void notices.process(),
  });
  const created = await store.create(
    eventInput({
      target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
      createdBy: {
        hostId: store.hostId,
        workspaceId: 'ws',
        sessionId: 'creator',
      },
      ...event,
    }),
  );
  const fire = async () => {
    const claim = (await store.claim(created.id, now()))!;
    await dispatcher.dispatch(claim.event, claim.occurrence);
    return claim.occurrence.id;
  };
  return { store, sessions, notices, dispatcher, created, fire, onError };
}

describe('calendar completion notices', () => {
  it('tells a live creator with followUp once the prompt run succeeded, without the prompt or error text', async () => {
    const { store, notices, fire } = await setup();
    try {
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      await notices.process();
      const id = await fire();
      await notices.process();
      expect(door.admit).toHaveBeenCalledTimes(1);
      const [message, delivery, key] = door.admit.mock.calls[0]!;
      expect(delivery).toBe('followUp');
      expect(key).toBe(`calendar:${id}:outcome`);
      expect(message.text).toBe('Calendar event "Check status" finished successfully.');
      expect(JSON.stringify(message)).not.toContain('Check the status');
      expect((await store.notice(id))?.state).toBe('delivered');
      await notices.process();
      expect(door.admit).toHaveBeenCalledTimes(1);
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('reports a failed run with a fixed phrase, never the raw error', async () => {
    const { store, notices, sessions, fire } = await setup();
    try {
      vi.mocked(sessions.service.prompt!).mockRejectedValueOnce(new Error('secret-token-123'));
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      const id = await fire();
      await notices.process();
      expect(door.admit.mock.calls[0]![0].text).toBe('Calendar event "Check status" failed.');
      expect(JSON.stringify(await store.notice(id))).not.toContain('secret-token-123');
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('hands the outcome to the child report ledger, with the child session, instead of the legacy sink', async () => {
    const reportFromHost = vi.fn(async () => 'accepted' as const);
    const { store, notices, sessions, fire } = await setup({}, {}, () => ({ reportFromHost }));
    try {
      vi.mocked(sessions.service.prompt!).mockRejectedValueOnce(new Error('secret-token-123'));
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      const id = await fire();
      await notices.process();
      expect(door.admit).not.toHaveBeenCalled();
      expect(reportFromHost).toHaveBeenCalledWith(
        expect.objectContaining({
          key: `calendar:${id}:outcome`,
          childSessionId: 'new-session',
          parentSessionId: 'creator',
          workspaceId: 'ws',
          outcome: 'failed',
          summary: 'Calendar event "Check status" failed.',
        }),
      );
      expect(JSON.stringify(reportFromHost.mock.calls)).not.toContain('secret-token-123');
      expect((await store.notice(id))?.state).toBe('delivered');
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('tells the creator when the new session could not even be created', async () => {
    const { store, notices, sessions, fire } = await setup();
    try {
      vi.mocked(sessions.service.create!).mockRejectedValueOnce(new Error('no capacity'));
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      const id = await fire();
      await notices.process();
      expect(door.admit.mock.calls[0]![0].text).toBe('Calendar event "Check status" failed.');
      expect((await store.notice(id))?.state).toBe('delivered');
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('holds a sleeping creator notice, then appends on mount before live registration without starting a run', async () => {
    const { store, notices, sessions, fire } = await setup({}, { creator: 'dormant' });
    try {
      const id = await fire();
      await notices.process();
      expect((await store.notice(id))?.state).toBe('pending');
      expect(sessions.service.revive).not.toHaveBeenCalled();
      const door = sink();
      door.admit.mockRejectedValue(new Error('session is busy'));
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      await notices.process();
      expect((await store.notice(id))?.state).toBe('pending');
      expect(door.admit).toHaveBeenCalledWith(expect.anything(), 'append', `calendar:${id}:outcome`);
      door.admit.mockClear().mockResolvedValue(undefined);
      sessions.set('live');
      await notices.retry();
      expect(door.admit).toHaveBeenCalledWith(expect.anything(), 'append', `calendar:${id}:outcome`);
      expect(sessions.service.revive).not.toHaveBeenCalled();
      expect((await store.notice(id))?.state).toBe('delivered');
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('uses the same passive request key after losing the delivery acknowledgement', async () => {
    const { store, notices, sessions, fire, onError } = await setup({}, { creator: 'dormant' });
    const restarted = createCalendarNotices({
      run: (program, signal) => Effect.runPromise(program, { signal }),
      store,
      sessions: sessions.service,
      onError,
    });
    try {
      const id = await fire();
      await notices.process();
      const first = sink();
      const commit = vi.spyOn(store, 'setNotice').mockRejectedValueOnce(new Error('delivery acknowledgement lost'));
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, first.sink);
      await vi.waitFor(() => expect(onError).toHaveBeenCalled());
      expect((await store.notice(id))?.state).toBe('pending');
      expect(first.admit).toHaveBeenCalledWith(expect.anything(), 'append', `calendar:${id}:outcome`);
      commit.mockRestore();
      notices.dispose();
      sessions.set('live');
      const second = sink();
      restarted.attach({ sessionId: 'creator', workspaceId: 'ws' }, second.sink);
      await restarted.process();
      expect(second.admit.mock.calls).toEqual(first.admit.mock.calls);
      expect((await store.notice(id))?.state).toBe('delivered');
      expect(sessions.service.revive).not.toHaveBeenCalled();
    } finally {
      restarted.dispose();
      notices.dispose();
      await store.close();
    }
  });
  it('marks a vanished or moved recipient unavailable instead of recreating or redirecting it', async () => {
    const { store, notices, sessions, fire } = await setup();
    try {
      const id = await fire();
      sessions.set('gone');
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      await notices.process();
      expect(door.admit).not.toHaveBeenCalled();
      expect((await store.notice(id))?.state).toBe('unavailable');
      expect(sessions.service.create).toHaveBeenCalledTimes(1);
    } finally {
      notices.dispose();
      await store.close();
    }
    const other = await setup({}, { workspace: 'other' });
    try {
      const id = await other.fire();
      const door = sink();
      other.notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      await other.notices.process();
      expect(door.admit).not.toHaveBeenCalled();
      expect((await other.store.notice(id))?.state).toBe('unavailable');
    } finally {
      other.notices.dispose();
      await other.store.close();
    }
  });

  it('does not notify when the host verified no creator', async () => {
    const { store, fire } = await setup({}, { creator: 'gone' });
    try {
      const id = await fire();
      expect(await store.notice(id)).toBeUndefined();
    } finally {
      await store.close();
    }
  });

  it('leaves the notice pending when admission fails, and a retry with the same key delivers once', async () => {
    const { store, notices, fire, onError } = await setup();
    try {
      const door = sink();
      door.admit.mockRejectedValue(new Error('not ready'));
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      const id = await fire();
      await notices.process();
      expect(onError).toHaveBeenCalled();
      expect((await store.notice(id))?.state).toBe('pending');
      door.admit.mockResolvedValue(undefined);
      await notices.process();
      expect(new Set(door.admit.mock.calls.map((call) => call[2]))).toEqual(new Set([`calendar:${id}:outcome`]));
      expect((await store.notice(id))?.state).toBe('delivered');
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  it('turns a run still going at restart into an interrupted notice, delivered after restart', async () => {
    const { store, notices, sessions, created, fire } = await setup();
    try {
      let release!: () => void;
      vi.mocked(sessions.service.prompt!).mockReturnValueOnce(
        Promise.resolve({
          settled: new Promise<void>((resolve) => (release = resolve)),
        }),
      );
      void fire();
      await vi.waitFor(async () => expect((await store.history(created.id))[0]?.state).toBe('running'));
      const id = (await store.history(created.id))[0]!.id;
      expect((await store.notice(id))?.state).toBe('running');
      await store.recover(Date.now() + 1);
      expect((await store.notice(id))?.outcome).toBe('interrupted');
      const door = sink();
      notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
      await notices.process();
      expect(door.admit.mock.calls[0]![0].text).toContain('was interrupted');
      release();
    } finally {
      notices.dispose();
      await store.close();
    }
  });

  describe('workflow runs', () => {
    const workflowEvent = { prompt: undefined, workflow: { key: 'build' } };
    type Evidence = Awaited<ReturnType<PoWorkflowOutcomeService['read']>>;
    const stateful = () => {
      let latest: Evidence = { pending: true };
      const read = vi.fn(async () => latest);
      return {
        service: { read } as PoWorkflowOutcomeService,
        read,
        finish(evidence: Evidence) {
          latest = evidence;
        },
      };
    };
    const launched = async (context: Awaited<ReturnType<typeof setup>>) => {
      const { store, created } = context;
      const claim = (await store.claim(created.id, Date.now() + 1_000_000))!;
      await store.setOccurrence(claim.occurrence.id, { state: 'running' }, 'queued');
      await store.setOccurrence(claim.occurrence.id, { sessionId: 'new-session' }, 'running', {
        open: {
          recipient: { sessionId: 'creator', workspaceId: 'ws' },
          title: 'Build',
        },
      });
      await store.setOccurrence(claim.occurrence.id, { state: 'succeeded', workflowRun: run }, 'running', {
        state: 'awaiting-workflow',
        workflowRun: run,
      });
      return claim.occurrence.id;
    };

    it('waits through pending evidence and notifies once the final outcome is proven', async () => {
      const context = await setup(workflowEvent);
      const { store, notices } = context;
      try {
        const flow = stateful();
        const door = sink();
        notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
        notices.watchWorkflows(() => flow.service);
        const id = await launched(context);
        expect((await store.getOccurrence(id))?.state).toBe('succeeded');
        await notices.process();
        await vi.waitFor(() => expect(flow.read.mock.calls.length).toBeGreaterThan(1));
        expect(door.admit).not.toHaveBeenCalled();
        expect(flow.read).toHaveBeenCalledWith(run);
        flow.finish({ outcome: 'failed' });
        await vi.waitFor(() => expect(door.admit).toHaveBeenCalledTimes(1));
        await Promise.all([notices.process(), notices.process()]);
        expect(door.admit).toHaveBeenCalledOnce();
        expect(door.admit.mock.calls[0]![0].text).toBe('Calendar event "Build" failed.');
      } finally {
        notices.dispose();
        await store.close();
      }
    });

    it('covers a workflow that finished before the host mounted, and fails closed while no reader exists', async () => {
      const context = await setup(workflowEvent);
      const { store, notices } = context;
      try {
        const flow = stateful();
        flow.finish({ outcome: 'succeeded' });
        const door = sink();
        notices.attach({ sessionId: 'creator', workspaceId: 'ws' }, door.sink);
        const id = await launched(context);
        await notices.process();
        expect((await store.notice(id))?.state).toBe('awaiting-workflow');
        expect(door.admit).not.toHaveBeenCalled();
        notices.watchWorkflows(() => flow.service);
        await vi.waitFor(() => expect(door.admit).toHaveBeenCalledTimes(1));
        expect(door.admit.mock.calls[0]![0].text).toBe('Calendar event "Build" finished successfully.');
      } finally {
        notices.dispose();
        await store.close();
      }
    });

    it('keeps an older receipt without a run key pending and never reads it', async () => {
      const context = await setup(workflowEvent);
      const { store, notices } = context;
      try {
        const flow = stateful();
        flow.finish({ outcome: 'succeeded' });
        notices.watchWorkflows(() => flow.service);
        const id = await launched(context);
        await store.setNotice(
          id,
          { workflowRun: { runId: run.runId, ownerSessionId: run.ownerSessionId } },
          'awaiting-workflow',
        );
        await notices.process();
        expect(flow.read).not.toHaveBeenCalled();
        expect((await store.notice(id))?.state).toBe('awaiting-workflow');
      } finally {
        notices.dispose();
        await store.close();
      }
    });

    it('does not poll without a waiting receipt', async () => {
      const { store, notices } = await setup(workflowEvent);
      try {
        const flow = stateful();
        notices.watchWorkflows(() => flow.service);
        await notices.process();
        await new Promise((done) => setTimeout(done, 60));
        expect(flow.read).not.toHaveBeenCalled();
      } finally {
        notices.dispose();
        await store.close();
      }
    });
  });
});
