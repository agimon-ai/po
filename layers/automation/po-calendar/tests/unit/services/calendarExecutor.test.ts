import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoWorkflowLaunchService, PoWorkflowRunRef } from '@agimon-ai/po-core/workflow';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { PoLoopLaunchersService } from '../../../src/schemas/loopLaunchers';
import { createCalendarDispatcher } from '../../../src/services/calendarDispatcher';
import { createCalendarExecutors, createCalendarSessionExecutor } from '../../../src/services/calendarExecutor';
import type { CalendarAssignment, CalendarOccurrence, CalendarWorkflow } from '../../../src/types/calendar';
import { eventInput, fixtureStore } from './calendarTestSupport';

const receipt: PoWorkflowRunRef = {
  runId: 'workflow-run',
  ownerSessionId: 'target-session',
  runKey: 'release-run',
  registryWorkspace: '/ws',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture(
  workflow?: CalendarWorkflow,
  central = false,
  sessionOwned = false,
  assignment?: CalendarAssignment,
) {
  const { store, now } = await fixtureStore();
  cleanups.push(() => store.close());
  const { prompt: _prompt, ...base } = eventInput({
    target: { kind: 'newSession', workspaceId: 'ws', cwd: '/ws' },
    ...(sessionOwned ? { owner: { level: 'session', workspaceId: 'ws', sessionId: 'target-session' } } : {}),
  });
  const event = await store.create({
    ...base,
    ...(assignment ? { assignment } : {}),
    ...(workflow ? { workflow } : { action: { launcherId: 'plugin.sync', input: { board: 'main' } } }),
    ...(central
      ? {
          centralJob: {
            origin: { hostId: 'source', owner: base.owner },
            lane: { securityScope: 'private', setupDigest: 'applied' },
          },
        }
      : {}),
  });
  const claim = (await store.claim(event.id, now()))!;
  // Central execution reads the worker's already-started local delivery, not authority mutations.
  const occurrence: CalendarOccurrence = central
    ? {
        ...claim.occurrence,
        state: 'running',
        sessionId: 'target-session',
        centralJob: { ...claim.occurrence.centralJob!, phase: 'started' },
      }
    : (await store.setOccurrence(claim.occurrence.id, { state: 'running', sessionId: 'target-session' }))!;
  if (central) vi.spyOn(store, 'getOccurrence').mockResolvedValue(occurrence);
  const launch = vi.fn<PoWorkflowLaunchService['launch']>(async () => ({ ...receipt }));
  const runOnce = vi.fn<PoLoopLaunchersService['runOnce']>(async () => ({ summary: 'Synced 3 cards' }));
  const modes = vi.fn((): readonly string[] => []);
  const selection = vi.fn(() => ({ profile: 'owner', preset: 'default', domains: [] }));
  const workflows = vi.fn((): PoWorkflowLaunchService | undefined => ({ launch }));
  const executor = createCalendarSessionExecutor({
    sessionId: 'target-session',
    store,
    // Only runOnce is consumed here. Registry validation is covered by the launcher tests.
    launchers: { runOnce } as unknown as PoLoopLaunchersService,
    workflows,
    modes,
    selection,
  });
  const signal = new AbortController().signal;
  return { store, event, occurrence, launch, runOnce, modes, workflows, executor, signal };
}

describe('calendar session executor', () => {
  it('executes the started central snapshot after its event changes, ignoring caller payload', async () => {
    const f = await fixture(undefined, true);
    const current = await f.store.update(f.event.id, {
      action: { launcherId: 'plugin.sync', input: { board: 'next' } },
    });
    const readEvent = vi.spyOn(f.store, 'get');
    await f.executor.run({ ...f, event: { ...current, action: { launcherId: 'forged', input: {} } } });
    expect(f.runOnce.mock.calls.map((call) => call[1])).toEqual([{ board: 'main' }]);
    expect(readEvent).not.toHaveBeenCalled();
  });

  it.each([{ key: 'release' }, { key: 'release', inputs: { tag: 'v1' }, prompt: 'Publish this tag' }])(
    'launches the saved workflow with only its configured overrides: %j',
    async (workflow) => {
      const f = await fixture(workflow);
      // The request is only a locator. Persisted execution data is authoritative.
      const requested = { ...f.event, workflow: { key: 'untrusted' } };
      const result = await f.executor.run({ event: requested, occurrence: f.occurrence, signal: f.signal });
      const { key, ...overrides } = workflow;
      expect(f.launch).toHaveBeenCalledExactlyOnceWith({ source: 'repo', key }, overrides);
      expect(result).toEqual({ workflowRun: receipt });
      expect(result.workflowRun).not.toBe(f.launch.mock.settledResults[0].value);
      expect(f.runOnce).not.toHaveBeenCalled();
    },
  );

  it('passes the saved action input, fire identity and cancellation signal to runOnce', async () => {
    const f = await fixture();
    await expect(
      f.executor.run({ ...f, event: { ...f.event, action: { launcherId: 'forged', input: {} } } }),
    ).resolves.toEqual({ summary: 'Synced 3 cards' });
    expect(f.runOnce).toHaveBeenCalledExactlyOnceWith(
      'plugin.sync',
      { board: 'main' },
      {
        eventId: f.event.id,
        occurrenceId: f.occurrence.id,
        sessionId: 'target-session',
        signal: f.signal,
      },
    );
    expect(f.launch).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong session', { sessionId: 'other-session' }],
    ['wrong version', { revision: 2 }],
    ['another event', { eventId: 'other-event' }],
    ...(['queued', 'succeeded', 'failed', 'skipped', 'interrupted', 'blocked'] as const).map(
      (state) => [state, { state }] as const,
    ),
  ] satisfies (readonly [string, Partial<CalendarOccurrence>])[])(
    'refuses a persisted fire with %s before invoking plugins',
    async (_reason, patch) => {
      const f = await fixture();
      vi.spyOn(f.store, 'getOccurrence').mockResolvedValue({ ...f.occurrence, ...patch });
      await expect(f.executor.run(f)).rejects.toThrow('Calendar fire no longer matches this session.');
      expect(f.runOnce).not.toHaveBeenCalled();
      expect(f.workflows).not.toHaveBeenCalled();
    },
  );

  it.each(['event', 'occurrence'] as const)('refuses a missing %s', async (missing) => {
    const f = await fixture();
    if (missing === 'event') vi.spyOn(f.store, 'get').mockResolvedValue(undefined);
    else vi.spyOn(f.store, 'getOccurrence').mockResolvedValue(undefined);
    await expect(f.executor.run(f)).rejects.toThrow('Calendar fire no longer matches this session.');
    expect(f.runOnce).not.toHaveBeenCalled();
    expect(f.workflows).not.toHaveBeenCalled();
  });

  it('checks assigned modes at execution time, before launch', async () => {
    const f = await fixture({ key: 'release' });
    await f.store.update(f.event.id, { assignment: { modes: ['review'] } });
    const current = (await f.store.get(f.event.id))!;
    vi.spyOn(f.store, 'getOccurrence').mockResolvedValue({ ...f.occurrence, revision: current.revision });
    await expect(f.executor.run(f)).rejects.toThrow('Modes are not active');
    expect(f.launch).not.toHaveBeenCalled();
    f.modes.mockReturnValue(['review']);
    await expect(f.executor.run(f)).resolves.toEqual({ workflowRun: receipt });
  });

  it('refuses a pre-cancelled fire without reading the store', async () => {
    const f = await fixture();
    const read = vi.spyOn(f.store, 'get');
    const controller = new AbortController();
    const reason = new Error('Cancelled by user');
    controller.abort(reason);
    await expect(f.executor.run({ ...f, signal: controller.signal })).rejects.toBe(reason);
    expect(read).not.toHaveBeenCalled();
    expect(f.runOnce).not.toHaveBeenCalled();
  });

  it('does not launch a workflow cancelled while reading the saved fire', async () => {
    const f = await fixture({ key: 'release' });
    const read = deferred<typeof f.event>();
    vi.spyOn(f.store, 'get').mockReturnValue(read.promise);
    const controller = new AbortController();
    const reason = new Error('Cancelled during lookup');
    const execution = f.executor.run({ ...f, signal: controller.signal });
    controller.abort(reason);
    read.resolve(f.event);
    await expect(execution).rejects.toBe(reason);
    expect(f.launch).not.toHaveBeenCalled();
  });

  it('rejects unavailable workflows and malformed launch receipts', async () => {
    const f = await fixture({ key: 'release' });
    f.workflows.mockReturnValue(undefined);
    await expect(f.executor.run(f)).rejects.toThrow('Workflows are unavailable');
    expect(f.launch).not.toHaveBeenCalled();
    f.workflows.mockReturnValue({ launch: f.launch });
    f.launch.mockResolvedValue({ ...receipt, runId: '' });
    await expect(f.executor.run(f)).rejects.toThrow('Workflow launch returned an invalid receipt.');
  });
});

describe('session executor through the dispatcher', () => {
  async function dispatchedFixture(workflow?: CalendarWorkflow, sessionOwned = false, assignment?: CalendarAssignment) {
    const f = await fixture(workflow, false, sessionOwned, assignment);
    await f.store.setOccurrence(f.occurrence.id, { state: 'queued' });
    const executors = createCalendarExecutors();
    executors.register('target-session', f.executor);
    const sessions: PoHubSessionService = {
      create: vi.fn(async () => ({ sessionId: 'target-session', workspaceId: 'ws', cwd: '/ws' })),
      close: vi.fn(async () => undefined),
      isLive: vi.fn(() => true),
      scopes: vi.fn(() => [{ sessionId: 'target-session', workspaceId: 'ws', cwd: '/ws' }]),
      dormant: vi.fn(() => []),
      revive: vi.fn(async () => undefined),
      prompt: vi.fn(async () => ({ settled: Promise.resolve() })),
      release: vi.fn(async () => undefined),
      readExecutionState: vi.fn(async () => ({ isIdle: true, hasPendingMessages: false })),
    };
    const dispatcher = createCalendarDispatcher({ store: f.store, sessions, executors, onError: vi.fn() });
    cleanups.push(async () => dispatcher.dispose());
    return { ...f, sessions, executors, dispatcher };
  }

  it('records the receipt as soon as launch returns and keeps the workflow session open', async () => {
    const f = await dispatchedFixture({ key: 'release', inputs: { tag: 'v1' }, prompt: 'Ship it' });
    await f.dispatcher.dispatch(f.event, f.occurrence);
    expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({ state: 'succeeded', workflowRun: receipt });
    expect(f.sessions.prompt).not.toHaveBeenCalled();
    expect(f.sessions.release).not.toHaveBeenCalled();
    expect(f.sessions.close).not.toHaveBeenCalled();
  });

  it.each(['live', 'dormant'] as const)(
    'launches through the %s event owner without creating a Calendar session',
    async (state) => {
      const f = await dispatchedFixture({ key: 'release' }, true);
      const run = { ...receipt, ownerSessionId: 'workflow-session' };
      f.launch.mockResolvedValue(run);
      if (state === 'dormant') {
        vi.mocked(f.sessions.isLive).mockReturnValueOnce(false);
        vi.mocked(f.sessions.dormant!).mockReturnValue([
          { sessionId: 'target-session', workspaceId: 'ws', name: 'Owner' },
        ]);
      }
      await f.dispatcher.dispatch(f.event, f.occurrence);
      expect(f.sessions.revive).toHaveBeenCalledTimes(state === 'dormant' ? 1 : 0);
      expect(f.sessions.create).not.toHaveBeenCalled();
      expect(f.sessions.release).not.toHaveBeenCalled();
      expect(f.launch).toHaveBeenCalledExactlyOnceWith({ source: 'repo', key: 'release' }, {});
      expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({
        state: 'succeeded',
        sessionId: 'target-session',
        workflowRun: run,
      });
    },
  );

  it('blocks a scheduled workflow when its event owner is missing without creating a substitute', async () => {
    const f = await dispatchedFixture({ key: 'release' }, true);
    vi.mocked(f.sessions.isLive).mockReturnValue(false);
    await f.dispatcher.dispatch(f.event, f.occurrence);
    expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({ state: 'blocked', error: 'target-missing' });
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
  });

  it('fails when the event assignment does not match the existing owner without creating a substitute', async () => {
    const f = await dispatchedFixture({ key: 'release' }, true, { preset: 'other' });
    await f.dispatcher.dispatch(f.event, f.occurrence);
    expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({
      state: 'failed',
      error: expect.stringContaining('active preset'),
    });
    expect(f.sessions.create).not.toHaveBeenCalled();
    expect(f.launch).not.toHaveBeenCalled();
  });
  it('fails only the fire when an action is missing, leaving the event active', async () => {
    const f = await dispatchedFixture();
    f.runOnce.mockRejectedValue(new Error('Unknown action: plugin.sync'));
    await f.dispatcher.dispatch(f.event, f.occurrence);
    expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({
      state: 'failed',
      error: 'Unknown action: plugin.sync',
    });
    expect(await f.store.get(f.event.id)).toMatchObject({ status: 'active' });
    expect(f.sessions.prompt).not.toHaveBeenCalled();
    expect(f.sessions.release).toHaveBeenCalledWith('target-session', { onlyIfIdle: true });
  });

  it.each(['cancel', 'dispose'] as const)('signals %s and never records a late action success', async (operation) => {
    const f = await dispatchedFixture();
    const started = deferred<AbortSignal>();
    const completion = deferred<{ summary: string }>();
    f.runOnce.mockImplementation(async (_launcher, _input, execution) => {
      started.resolve(execution.signal);
      return completion.promise;
    });
    const delivery = f.dispatcher.dispatch(f.event, f.occurrence);
    const signal = await started.promise;
    if (operation === 'cancel') f.dispatcher.cancel(f.event.id);
    else f.dispatcher.dispose();
    expect(signal.aborted).toBe(true);
    completion.resolve({ summary: 'Late success' });
    await delivery;
    expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({
      state: operation === 'cancel' ? 'failed' : 'running',
    });
    expect((await f.store.getOccurrence(f.occurrence.id))?.summary).toBeUndefined();
    if (operation === 'dispose') {
      await f.store.recover(200000);
      expect(await f.store.getOccurrence(f.occurrence.id)).toMatchObject({ state: 'interrupted' });
      const restarted = createCalendarDispatcher({
        store: f.store,
        sessions: f.sessions,
        executors: f.executors,
        onError: vi.fn(),
      });
      cleanups.push(async () => restarted.dispose());
      await restarted.dispatch(f.event, f.occurrence);
      expect(f.runOnce).toHaveBeenCalledTimes(1);
    }
  });
});
