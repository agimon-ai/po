import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import type { ProfileWakeDefaults } from '@agimon-ai/po-profile';
import { expect, it, vi } from 'vitest';

import { createWakeAdminNamespace, registerWakeAdmin } from '../../../src/services/wakeAdmin';
import type { WakeAdminOptions } from '../../../src/services/wakeAdmin/type';
import { openWakeDeadlines } from './openWakeDeadlines';

type Wake = { period: string; prompt?: string };

function fixture(
  options: {
    store?: WakeAdminOptions['planner'];
    evaluatorStore?: WakeAdminOptions['evaluator'];
    help?: boolean;
    readOnly?: boolean;
    profile?: string | null;
  } = {},
) {
  const saved: { wake?: Wake; revision: number } = { wake: { period: '1h', prompt: 'Check in.' }, revision: 1 };
  const defaults = {
    read: vi.fn(async () => ({
      wake: saved.wake && { ...saved.wake, periodMs: 3_600_000 },
      revision: options.readOnly ? undefined : `r${saved.revision}`,
      readOnly: !!options.readOnly,
    })),
    write: vi.fn(async (_name: string, edit: { wake: Wake; expectedRevision: string }) => {
      if (edit.expectedRevision !== `r${saved.revision}`) throw new Error('stale revision');
      saved.wake = edit.wake;
      saved.revision++;
      return { revision: `r${saved.revision}` };
    }),
  } as unknown as ProfileWakeDefaults;
  const selection = { state: { mode: options.help === false ? [] : ['help'] } };
  const listeners = new Set<(value: { state: { mode: string[] } }) => void>();
  const notify = vi.fn();
  const agent = {
    context: { selection, client: { notify } },
    assertActive: vi.fn(),
    subscribeSelection: (listener: (value: { state: { mode: string[] } }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PoHeadlessHostService;
  const refresh = vi.fn(async () => undefined);
  const planner: { model?: string; thinkingLevel?: string } = {};
  const plannerStore = {
    read: vi.fn(async () => ({ ...planner })),
    write: vi.fn(async (next: typeof planner) => {
      delete planner.model;
      delete planner.thinkingLevel;
      Object.assign(planner, next);
    }),
  };
  const evaluator: {
    enabled?: boolean;
    steeringPacketEnabled?: boolean;
    model?: string;
    thinkingLevel?: string;
    maxTurns?: number;
    timeoutMs?: number;
  } = {};
  const evaluatorStore = {
    read: vi.fn(async () => ({ ...evaluator })),
    write: vi.fn(async (next: typeof evaluator) => {
      delete evaluator.enabled;
      delete evaluator.steeringPacketEnabled;
      delete evaluator.model;
      delete evaluator.thinkingLevel;
      delete evaluator.maxTurns;
      delete evaluator.timeoutMs;
      Object.assign(evaluator, next);
    }),
  };
  const profileName = options.profile === undefined ? 'work' : options.profile;
  const wakeOptions = {
    sessionId: 'session',
    agent,
    planner: options.store ?? (plannerStore as never),
    ...(options.evaluatorStore === undefined
      ? { evaluator: evaluatorStore as never }
      : { evaluator: options.evaluatorStore }),
    profile: () => (profileName ? ({ profileName, settings: { wake: { periodMs: 3_600_000 } } } as never) : undefined),
    defaults: () => defaults,
    describe: async () => ({
      trustedAssistant: true,
      period: { ms: 3_600_000, source: 'profile' as const },
      deadlines: [{ slot: 'self' as const, at: 5, origin: 'model' as const }],
    }),
    refresh: () => refresh,
  };
  const namespace = createWakeAdminNamespace(wakeOptions);
  const bind = (run: Record<string, unknown> = {}) =>
    namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...run,
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
  /** What core does: resolve, describe, then replay the resolved list once the owner approves. */
  const approve = async (...args: unknown[]) => {
    const policy = namespace.approval!.setProfileDefaults!;
    const resolved = [...((await policy.resolve!(args)) as unknown[])];
    const card = await policy.describe(resolved[0], { arguments: resolved } as never);
    return {
      resolved,
      card,
      replay: () => bind({ approvedCall: { approvalId: 'a' } }).setProfileDefaults!(...resolved),
    };
  };
  const approvePlanner = async (...args: unknown[]) => {
    const policy = namespace.approval!.setPlanner!;
    const resolved = [...((await policy.resolve!(args)) as unknown[])];
    const card = await policy.describe(resolved[0], { arguments: resolved } as never);
    return { resolved, card, replay: () => bind({ approvedCall: { approvalId: 'p' } }).setPlanner!(...resolved) };
  };
  const approveEvaluator = async (...args: unknown[]) => {
    const policy = namespace.approval!.setEvaluator!;
    const resolved = [...((await policy.resolve!(args)) as unknown[])];
    const card = await policy.describe(resolved[0], { arguments: resolved } as never);
    return { resolved, card, replay: () => bind({ approvedCall: { approvalId: 'e' } }).setEvaluator!(...resolved) };
  };
  return {
    saved,
    defaults,
    selection,
    listeners,
    notify,
    refresh,
    wakeOptions,
    namespace,
    bind,
    approve,
    planner,
    plannerStore,
    approvePlanner,
    evaluator,
    evaluatorStore,
    approveEvaluator,
  };
}

it('reads saved, applied and armed wake state for the Help main agent without nudge text', async () => {
  const f = fixture();
  const read = (await f.bind().read!()) as { deadlines: unknown[] };
  expect(read).toMatchObject({
    profile: 'work',
    saved: { revision: 'r1', readOnly: false, wake: { period: '1h' } },
    applied: { periodMs: 3_600_000 },
    trustedAssistant: true,
    period: { source: 'profile' },
    deadlines: [{ slot: 'self', at: 5, origin: 'model' }],
  });
  expect(JSON.stringify(read.deadlines)).not.toContain('prompt');
  await expect(f.bind({ caller: 'child' }).read!()).rejects.toThrow('main agent');
  expect(() => f.bind({ sessionId: 'other' })).toThrow('another session');
  await expect(fixture({ help: false }).bind().read!()).rejects.toThrow('needs Help mode');
  expect(f.namespace.approval!.setProfileDefaults).toMatchObject({ requirement: 'human', ownerOnly: true });
  expect(f.namespace.approval!.setPlanner).toMatchObject({ requirement: 'human', ownerOnly: true });
  expect(f.namespace.approval!.setEvaluator).toMatchObject({ requirement: 'human', ownerOnly: true });
});

it('sets the host-wide planner model and reasoning after approval, refusing stale and bad input', async () => {
  const f = fixture({ profile: null });
  await expect(f.bind().setPlanner!({ settings: {}, expected: {} })).rejects.toThrow('after the owner approves');
  const first = await f.approvePlanner({ model: 'openai/gpt-5-mini', thinkingLevel: 'medium' });
  expect(first.card.details).toEqual([
    { label: 'Model', value: 'Session model → openai/gpt-5-mini' },
    { label: 'Reasoning', value: 'None → medium' },
  ]);
  const stale = await f.approvePlanner({ thinkingLevel: 'high' });
  expect(await first.replay()).toEqual({ model: 'openai/gpt-5-mini', thinkingLevel: 'medium' });
  await expect(stale.replay()).rejects.toThrow('changed since the review');
  expect((await f.bind().read!()) as object).toMatchObject({ planner: f.planner, profile: null });

  // A left-out key keeps its value; null clears it.
  await (await f.approvePlanner({ model: null })).replay();
  expect(f.planner).toEqual({ thinkingLevel: 'medium' });

  await expect(f.approvePlanner({ model: 'gpt-5' })).rejects.toThrow('provider/model-id');
  await expect(f.approvePlanner({ thinkingLevel: 'extreme' })).rejects.toThrow('thinkingLevel');
  await expect(f.approvePlanner({ other: 1 })).rejects.toThrow('Nothing ran');
  expect(f.plannerStore.write).toHaveBeenCalledTimes(2);
});

it('merges a change into the saved block, writes only after approval, and re-applies the profile', async () => {
  const f = fixture();
  await expect(f.bind().setProfileDefaults!({ period: '2h' })).rejects.toThrow('after the owner approves');
  const { resolved, card, replay } = await f.approve({ period: '2h' });
  expect(resolved).toEqual([
    {
      profile: 'work',
      wake: { period: '2h', prompt: 'Check in.' },
      previousWake: { period: '1h', prompt: 'Check in.' },
      expectedRevision: 'r1',
    },
  ]);
  expect(card.details).toEqual(expect.arrayContaining([{ label: 'Period', value: '1h → 2h' }]));
  expect(card.content).toBe('Check in.');
  expect(await replay()).toEqual({ revision: 'r2', active: true, status: 'saved_refresh_requested' });
  expect(f.refresh).toHaveBeenCalledOnce();

  // null removes a key; the card says so.
  const removal = await f.approve({ prompt: null });
  expect(removal.resolved[0]).toMatchObject({ wake: { period: '2h' } });
  expect((removal.resolved[0] as { wake: Wake }).wake.prompt).toBeUndefined();
  expect(removal.card.details).toContainEqual({ label: 'Prompt', value: 'Removed' });
});

it('refuses a stale replay, a changed profile, read-only profiles and bad input without writing', async () => {
  const f = fixture();
  const first = await f.approve({ period: '2h' });
  const second = await f.approve({ period: '3h' });
  await first.replay();
  await expect(second.replay()).rejects.toThrow('stale revision');
  expect(f.saved.wake?.period).toBe('2h');

  await expect(fixture({ readOnly: true }).approve({ period: '2h' })).rejects.toThrow('cannot save');
  await expect(fixture({ profile: null }).approve({ period: '2h' })).rejects.toThrow('has no profile');
  await expect(f.approve({ period: '2h', other: 1 })).rejects.toThrow('Nothing ran');
  await expect(f.approve({})).rejects.toThrow('Nothing ran');
  await expect(f.approve({ fallbackModel: 'openai/gpt-5' })).rejects.toThrow('Nothing ran');

  const resolved = (await f.approve({ period: '4h' })).resolved;
  const other = { ...(resolved[0] as object), profile: 'home' };
  await expect(f.bind({ approvedCall: { approvalId: 'a' } }).setProfileDefaults!(other)).rejects.toThrow(
    'selected profile changed',
  );
  // The first replay and the stale one, which the revision check refused; nothing else reached the writer.
  expect(f.defaults.write).toHaveBeenCalledTimes(2);
});

it('registers only while Help is on', () => {
  const f = fixture({ help: false });
  const dispose = vi.fn();
  const register = vi.fn((_namespace: { when?: unknown; access?: unknown }) => ({ dispose }));
  const stop = registerWakeAdmin(f.wakeOptions, register);
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]![0]).toMatchObject({ when: { state: { mode: 'help' } }, access: { caller: 'main' } });
  for (const listener of f.listeners) listener({ state: { mode: ['help'] } });
  for (const listener of f.listeners) listener({ state: { mode: [] } });
  expect(register).toHaveBeenCalledOnce();
  expect(dispose).not.toHaveBeenCalled();
  stop();
  expect(dispose).toHaveBeenCalledOnce();
});

it('preserves immutable reconnect evidence after intervening edits and reports saved_refresh_requested on lag', async () => {
  const f = fixture();
  const { resolved, card, replay } = await f.approve({ period: '3h', prompt: 'New prompt' });
  expect(card.details).toContainEqual({ label: 'Period', value: '1h → 3h' });
  expect(card.details).toContainEqual({ label: 'Revision', value: 'r1' });

  // Simulate an intervening edit before reconnect/re-describe: the captured snapshot must stay immutable.
  f.saved.wake = { period: '6h', prompt: 'Other edit' };
  f.saved.revision = 2;
  const reconnected = await f.namespace.approval!.setProfileDefaults!.describe(resolved[0], {
    arguments: resolved,
  } as never);
  expect(reconnected.details).toContainEqual({ label: 'Period', value: '1h → 3h' });
  expect(reconnected.details).toContainEqual({ label: 'Revision', value: 'r1' });
  expect(reconnected.content).toBe('New prompt');

  // Replaying the stale approval writes nothing and refuses.
  await expect(replay()).rejects.toThrow('stale revision');
  expect(f.saved.wake).toEqual({ period: '6h', prompt: 'Other edit' });
});

it('atomically rejects competing approved creates, updates and clears', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    const f = fixture({ store: { read: store.planner, write: store.setPlanner } });
    for (const [winner, loser] of [
      ['a/one', 'a/two'],
      ['b/one', null],
      [null, 'c/one'],
    ] as const) {
      const first = await f.approvePlanner({ model: winner });
      const second = await f.approvePlanner({ model: loser });
      const results = await Promise.allSettled([first.replay(), second.replay()]);
      expect(results[0].status).toBe('fulfilled');
      expect(results[1]).toMatchObject({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('changed since the review') }),
      });
      expect(await store.planner()).toEqual(winner ? { model: winner } : {});
    }
  } finally {
    await db.close();
  }
});

it('sets host-wide evaluator settings and budgets after approval, rejecting invalid, stale, and non-owner calls', async () => {
  const f = fixture({ profile: null });
  await expect(f.bind().setEvaluator!({ settings: {}, expected: {} })).rejects.toThrow('after the owner approves');
  await expect(f.bind({ caller: 'child' }).setEvaluator!({ settings: {}, expected: {} })).rejects.toThrow('main agent');
  const first = await f.approveEvaluator({
    enabled: false,
    steeringPacketEnabled: false,
    maxTurns: 10,
    timeoutMs: 45_000,
  });
  expect(first.card.details).toEqual([
    { label: 'Enabled', value: 'Default (enabled) → Disabled' },
    { label: 'Steering packet', value: 'Default (enabled) → Disabled' },
    { label: 'Max turns', value: 'Default (12) → 10' },
    { label: 'Timeout (ms)', value: 'Default (120000ms) → 45000ms' },
  ]);
  const stale = await f.approveEvaluator({ enabled: true });
  expect(await first.replay()).toEqual({
    enabled: false,
    steeringPacketEnabled: false,
    maxTurns: 10,
    timeoutMs: 45_000,
  });
  await expect(stale.replay()).rejects.toThrow('changed since the review');
  expect((await f.bind().read!()) as object).toMatchObject({ evaluator: f.evaluator, profile: null });

  // Omitted keys stay; null removes them.
  await (await f.approveEvaluator({ enabled: null, steeringPacketEnabled: null, timeoutMs: null })).replay();
  expect(f.evaluator).toEqual({ maxTurns: 10 });

  // Validation rejects bad types, bounds, and unknown keys.
  await expect(f.approveEvaluator({ enabled: 'yes' })).rejects.toThrow('enabled must be a boolean');
  await expect(f.approveEvaluator({ steeringPacketEnabled: 'no' })).rejects.toThrow(
    'steeringPacketEnabled must be a boolean',
  );
  // Wake checks take their model and effort from the host fast tier, never from here.
  await expect(f.approveEvaluator({ model: 'openai/gpt-5-nano' })).rejects.toThrow('fast model tier');
  await expect(f.approveEvaluator({ thinkingLevel: 'low' })).rejects.toThrow('Nothing ran');
  await expect(f.approveEvaluator({ maxTurns: 0 })).rejects.toThrow('maxTurns must be an integer');
  await expect(f.approveEvaluator({ maxTurns: 2.5 })).rejects.toThrow('maxTurns must be an integer');
  await expect(f.approveEvaluator({ maxTurns: 99 })).rejects.toThrow('maxTurns must be an integer');
  await expect(f.approveEvaluator({ timeoutMs: Number.POSITIVE_INFINITY })).rejects.toThrow(
    'timeoutMs must be a finite number',
  );
  await expect(f.approveEvaluator({ timeoutMs: 100 })).rejects.toThrow('timeoutMs must be a finite number');
  await expect(f.approveEvaluator({ timeoutMs: 999_999_999 })).rejects.toThrow('timeoutMs must be a finite number');
  await expect(f.approveEvaluator({ extra: true })).rejects.toThrow('Nothing ran');
  expect(f.evaluatorStore.write).toHaveBeenCalledTimes(2);
});

it('atomically rejects competing evaluator approvals and tolerates missing evaluator store on read', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    const f = fixture({ evaluatorStore: { read: store.evaluator, write: store.setEvaluator } });
    const a = await f.approveEvaluator({ maxTurns: 6 });
    const b = await f.approveEvaluator({ maxTurns: 16 });
    const results = await Promise.allSettled([a.replay(), b.replay()]);
    expect(results[0].status).toBe('fulfilled');
    expect(results[1]).toMatchObject({
      status: 'rejected',
      reason: expect.objectContaining({ message: expect.stringContaining('changed since the review') }),
    });
    expect(await store.evaluator()).toEqual({ maxTurns: 6 });
  } finally {
    await db.close();
  }

  const withoutEvaluator = createWakeAdminNamespace({
    ...fixture().wakeOptions,
    evaluator: undefined,
  });
  const bound = withoutEvaluator.bind({
    sessionId: 'session',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  expect((await bound.read!()) as object).toMatchObject({ evaluator: {} });
  await expect(withoutEvaluator.approval!.setEvaluator!.resolve!([{ enabled: false }])).rejects.toThrow(
    'not available',
  );
});

it('merges, describes, and clears adaptive minPeriod and maxPeriod in setProfileDefaults', async () => {
  const f = fixture();
  const approved = f.namespace.approval!.setProfileDefaults!;
  const [write] = (await approved.resolve!([{ minPeriod: '1h', maxPeriod: '6h' }])) as [
    { wake: Record<string, unknown> },
  ];
  expect(write.wake).toEqual({ period: '1h', minPeriod: '1h', maxPeriod: '6h', prompt: 'Check in.' });
  const card = await approved.describe!(write, { arguments: [write] } as never);
  expect(card.details).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: 'Min period', value: expect.stringContaining('1h') }),
      expect.objectContaining({ label: 'Max period', value: expect.stringContaining('6h') }),
    ]),
  );
  const bound = f.namespace.bind({
    sessionId: 'session',
    caller: 'main',
    approvedCall: true,
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as never) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  await bound.setProfileDefaults!(write);
  const [cleared] = (await approved.resolve!([{ period: null, minPeriod: null }])) as [
    { wake: Record<string, unknown> },
  ];
  expect(cleared.wake).toEqual({ maxPeriod: '6h', prompt: 'Check in.' });
  await expect(approved.resolve!([{ period: null, maxPeriod: null }])).rejects.toThrow('period or maxPeriod');
});

it('drops a legacy wake model list on the next budget approval and rejects approval after a change', async () => {
  const db = await createTestPoDb();
  try {
    const store = await openWakeDeadlines(db);
    const f = fixture({ evaluatorStore: { read: store.evaluator, write: store.setEvaluator } });
    const models = ['p/a', 'p/b'];
    await store.setEvaluator({ models }, {});
    // Wake checks use the host fast tier, so an older saved list is not carried forward.
    await (await f.approveEvaluator({ maxTurns: 6 })).replay();
    expect(await store.evaluator()).toEqual({ maxTurns: 6 });
    const stale = await f.approveEvaluator({ maxTurns: 7 });
    await store.setEvaluator({ maxTurns: 8 }, { maxTurns: 6 });
    await expect(stale.replay()).rejects.toThrow('changed since the review');
    await (await f.approveEvaluator({ maxTurns: 7 })).replay();
    expect(await store.evaluator()).toEqual({ maxTurns: 7 });
  } finally {
    await db.close();
  }
});
