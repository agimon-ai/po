import type { ParentContextCursor } from '@agimon-ai/po-core/childSession';
import { AGENT_SETTLED_ENTRY_TYPE } from '@agimon-ai/po-core/headless';
import { resolveWakePeriodBounds } from '@agimon-ai/po-core/hubChannel';
import { scopedNamespace } from '@agimon-ai/po-db/testing';
import { createTestPoDb } from '@agimon-ai/po-db/testing';
import { expect, it, vi } from 'vitest';

import migrations, { models } from '../../../generated/migrations';
const [migration] = migrations;
import { normalizeNextWakeMs } from '../../../src/schemas/wakeDecision';
import type { WakeProvider, WakeRecord } from '../../../src/schemas/wakeRecords';
import { createWake, describeWake, ROUTINE_QUIET_MS, WAKE_ROUTINE_TYPE } from '../../../src/services/wake';
import type {
  WakeAdmission,
  WakeEvaluationRequest,
  WakeEvaluationResult,
  WakeOpportunityMetadata,
} from '../../../src/services/wake/type';
import type { WakeDeadline, WakeOwner, WakePlan } from '../../../src/services/wakeDeadlines/type';
import { canonicalizeWakeOwnerPrincipal } from '../../../src/services/wakeDispositions';
import { deriveOpportunityIdentity } from '../../../src/services/wakeOpportunityPolicy';
import {
  bindWakeOpportunityStore,
  UNSOLICITED_COOLDOWN_MS,
  UNSOLICITED_DAILY_MAX,
} from '../../../src/services/wakeOpportunityStore';
import type { WakeOpportunityStore } from '../../../src/services/wakeOpportunityStore/type';
import { createWakeTelemetry, WAKE_TELEMETRY_EVENT } from '../../../src/services/wakeTelemetry';
import type { WakeTelemetry } from '../../../src/services/wakeTelemetry/type';
import { openWakeDeadlines } from './openWakeDeadlines';

const NOW = Date.UTC(2026, 0, 1, 12);
const HOUR = 3_600_000;

const event = (patch: Partial<WakeRecord> = {}): WakeRecord => ({
  source: '@agimon-ai/po-calendar',
  title: 'Check social',
  covers: false,
  line: '- Check social (every 1h)',
  ...patch,
});
const routine = (title: string, progress: string): WakeRecord => ({
  source: '@agimon-ai/po-task',
  title,
  covers: false,
  due: true,
  progress,
  line: `- ${title} (${progress})`,
});

function fixture(
  options: {
    entries?: Record<string, unknown>[];
    records?: WakeRecord[] | Error;
    bot?: { wakePeriodMs?: number } | undefined;
    wake?: { periodMs?: number; minPeriodMs?: number; maxPeriodMs?: number; prompt?: string };
    completion?: ReturnType<typeof completion>;
    plannerTimeoutMs?: number;
    noProviders?: boolean;
    profileName?: string;
    admission?: WakeAdmission;
    planner?: { model?: string; thinkingLevel?: 'medium' };
    providers?: WakeProvider[];
    telemetry?: WakeTelemetry;
    evaluate?: (request: WakeEvaluationRequest) => Promise<WakeEvaluationResult>;
    maxEvaluationRetries?: number;
    owner?: WakeOwner;
    opportunities?: WakeOpportunityStore;
    readExecutionState?: () => Promise<import('@agimon-ai/po-core/hubChannel').PoHubSessionExecutionState | undefined>;
    now?: () => number;
  } = {},
) {
  const entries = [...(options.entries ?? [{ id: '1', type: 'message', message: { role: 'user' } }])];
  const custom: Record<string, unknown>[] = [];
  const admit = vi.fn(async () => ({ requestId: 'r', settled: new Promise<void>(() => {}) }));
  const session = {
    entriesNewestFirst: async function* () {
      yield* [...entries].reverse();
    },
    customSnapshot: async (type: string) => {
      const entry = custom.findLast((entry) => entry['customType'] === type);
      return { available: true, entry };
    },
    appendCustomEntry: vi.fn(async (customType: string, data: unknown) => {
      custom.push({ type: 'custom', customType, data });
    }),
    admitMessage: admit,
  };
  const state = {
    bot: 'bot' in options ? options.bot : {},
    generation: 1,
    now: NOW,
    records: options.records ?? [],
    plan: undefined as WakeDeadline | undefined,
  };
  const schedule = vi.fn(async (_slot: string, _at: number, _preserve?: boolean) => undefined);
  const cancel = vi.fn(async () => undefined);
  const planned = async () => state.plan;
  const plan = vi.fn(async (_plan: WakePlan) => true);
  const dropModelPlan = vi.fn(async () => undefined);
  const provider: WakeProvider = {
    source: 'test',
    records: async () => {
      if (state.records instanceof Error) throw state.records;
      return state.records;
    },
  };
  const controller = new AbortController();
  const reopen = () =>
    createWake({
      admission: () => options.admission,
      trustedAssistant: () => state.bot,
      providers: () => (options.noProviders ? [] : (options.providers ?? [provider])),
      ...(options.telemetry ? { telemetry: options.telemetry } : {}),
      timer: { schedule, cancel, planned, plan, dropModelPlan },
      completion: () => options.completion as never,
      plannerTimeoutMs: options.plannerTimeoutMs ?? 50,
      ...(options.planner ? { planner: async () => options.planner! } : {}),
      ...(options.evaluate ? { evaluate: options.evaluate } : {}),
      ...(options.maxEvaluationRetries !== undefined ? { maxEvaluationRetries: options.maxEvaluationRetries } : {}),
      ...(options.owner ? { owner: options.owner } : {}),
      ...(options.opportunities ? { opportunities: options.opportunities } : {}),
      readExecutionState:
        options.readExecutionState ??
        (async () => ({ isIdle: true, hasPendingMessages: false, awaitingInput: false, pendingApprovalCount: 0 })),
      session: () => session as never,
      profile: () =>
        ({
          generation: state.generation,
          profileName: options.profileName,
          settings: options.wake ? { wake: options.wake } : undefined,
        }) as never,
      signal: controller.signal,
      now: () => (options.now ? options.now() : state.now),
    });
  return { wake: reopen(), reopen, admit, schedule, cancel, plan, dropModelPlan, session, state, custom, entries };
}
/** A side-model host whose one reply the test supplies. */
function completion(complete: () => Promise<unknown>, available = true) {
  return {
    model: { provider: 'session-provider', id: 'current/model' },
    textCompletion: { available: vi.fn(() => available) },
    toolCompletion: { complete: vi.fn(complete) },
  };
}
const reply = (...calls: [string, Record<string, unknown>?][]) => ({
  toolCalls: calls.map(([name, args], index) => ({ id: `c${index}`, name, arguments: args ?? {} })),
  usage: { totalTokens: 1 },
});
const outcomes = (f: ReturnType<typeof fixture>) =>
  f.custom
    .filter((entry) => entry['customType'] === 'po.wake-outcome')
    .map((entry) => (entry['data'] as { kind: string; status: string }).status);
const saveSettle = (f: ReturnType<typeof fixture>, runId: string, entryIds: string[]) =>
  f.custom.push({ customType: AGENT_SETTLED_ENTRY_TYPE, data: { runId, entryIds } });
const settle = (f: ReturnType<typeof fixture>, runId = 'run', entryIds = ['1']) => {
  saveSettle(f, runId, entryIds);
  return f.wake.settled({ runId });
};

it.each(['self', 'reminder', 'routine'] as const)(
  'uses host admission for %s without retrying a refusal',
  async (slot) => {
    const submit = vi.fn(async () => false as const);
    const f = fixture({
      records: slot === 'routine' ? [routine('Review', 'due')] : [],
      admission: { authorize: async () => true, submit },
    });
    expect(await f.wake.due({ ...selfRow(), slot }, async () => true)).toEqual({});
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ type: 'wake-nudge' }), selfRow().requestId);
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.schedule).not.toHaveBeenCalled();
    expect(outcomes(f)).toEqual([]);
  },
);

it('returns the delegated wake receipt without using environmental input', async () => {
  const settled = Promise.resolve();
  const submit = vi.fn(async () => ({ settled }));
  const f = fixture({ admission: { authorize: async () => true, submit } });
  expect(await f.wake.due(selfRow(), async () => true)).toEqual({ settled });
  expect(f.admit).not.toHaveBeenCalled();
  expect(outcomes(f)).toEqual(['delivered']);
});

it('rechecks authority after a held planner transcript read before any completion', async () => {
  let member = true;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const side = completion(async () => reply(['keep_default']));
  const authorize = vi.fn(async () => member);
  const f = fixture({
    completion: side,
    plannerTimeoutMs: 10_000,
    admission: {
      authorize,
      submit: async () => false,
    },
  });
  const original = f.session.entriesNewestFirst;
  let reads = 0;
  let reached = false;
  f.session.entriesNewestFirst = async function* () {
    if (++reads === 2) {
      reached = true;
      await held;
    }
    yield* original();
  };
  expect(await settle(f)).toBe('planning');
  await vi.waitFor(() => expect(reached).toBe(true));
  member = false;
  release();
  await vi.waitFor(() => expect(outcomes(f)).toContain('unavailable'));
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
  expect(f.plan).not.toHaveBeenCalled();
});

it('delivers the delayed reminder with a bounded summary and the original request ID', async () => {
  const f = fixture({ records: [event({ line: `- ${'x'.repeat(200)}` })] });
  await f.wake.due({ ...selfRow(), slot: 'reminder' }, async () => true);
  const [message, delivery, requestId] = f.admit.mock.calls[0] as unknown as [
    { type: string; text: string },
    string,
    string,
  ];
  expect(message.type).toBe('wake-nudge');
  expect(delivery).toBe('followUp');
  expect(requestId).toBe(selfRow().requestId);
  expect(message.text).toContain('Review your standing work');
  expect(message.text).not.toContain('x'.repeat(121));
  expect(message.text).toContain('does not authorize sending');
  expect(message.text).not.toMatch(/Calendar|task list/u);
  expect(outcomes(f)).toEqual(['delivered']);
});

it('uses the profile prompt on a delayed reminder and says when the summary is cut short', async () => {
  const records = Array.from({ length: 10 }, (_, index) => event({ title: `e${index}` }));
  const f = fixture({ records, wake: { periodMs: HOUR, prompt: 'Look around.' } });
  await f.wake.due({ ...selfRow(), slot: 'reminder' }, async () => true);
  const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
  expect(text.startsWith('Look around.')).toBe(true);
  expect(text).toContain('2 more not shown');
});

it('does not nudge an ordinary session, a missing record or a run with no input', async () => {
  expect(await settle(fixture({ bot: undefined }))).toBe('not-bot');
  expect(await settle(fixture(), 'run', [])).toBe('no-record');
  expect(await settle(fixture({ entries: [{ id: '1', type: 'message', message: { role: 'assistant' } }] }))).toBe(
    'no-input',
  );
});

it('does not spend a planner call when a record covers the assistant', async () => {
  const side = completion(async () => reply(['keep_default']));
  const f = fixture({ records: [event(), event({ title: 'soon', covers: true })], completion: side });
  expect(await settle(f)).toBe('covered');
  expect(f.admit).not.toHaveBeenCalled();
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
});

it('never reads an unavailable provider as nothing covering', async () => {
  const down = fixture({ records: new Error('central down') });
  expect(await settle(down)).toBe('unavailable');
  expect(down.admit).not.toHaveBeenCalled();
});

it('arms an initial reminder without a main turn or planner call', async () => {
  const side = completion(async () => reply(['keep_default']));
  const f = fixture({ completion: side });
  expect(await f.wake.recover()).toBe('deferred');
  expect(f.schedule).toHaveBeenCalledExactlyOnceWith('reminder', NOW + HOUR, true);
  expect(f.admit).not.toHaveBeenCalled();
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
});

it('defers to the reminder on settle and reopen when no model is available', async () => {
  const f = fixture();
  expect(await settle(f, 'old-run')).toBe('deferred');
  expect(await f.reopen().recover()).toBe('deferred');
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
  expect(f.admit).not.toHaveBeenCalled();
});

it('skips wake-only runs but plans after a mixed run without nudging', async () => {
  const nudge = { id: '1', type: 'message', message: { role: 'custom', customType: 'calendar-wake-nudge' } };
  const side = completion(async () => reply(['keep_default']));
  const only = fixture({ entries: [nudge], completion: side });
  expect(await settle(only)).toBe('nudge-only');
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
  const mixed = fixture({
    entries: [nudge, { id: '2', type: 'message', message: { role: 'user' } }],
    completion: side,
  });
  expect(await settle(mixed, 'run', ['1', '2'])).toBe('planning');
  await vi.waitFor(() => expect(outcomes(mixed)).toEqual(['keep']));
  expect(mixed.admit).not.toHaveBeenCalled();
});

it('leaves passive workflow notices alone', async () => {
  const notice = { id: '1', type: 'message', message: { role: 'custom', customType: 'calendar-outcome' } };
  const f = fixture({ entries: [notice] });
  expect(await settle(f)).toBe('passive-only');
  expect(f.admit).not.toHaveBeenCalled();
});

it('treats a child report as real activity, not a passive notice', async () => {
  const report = { id: '1', type: 'message', message: { role: 'custom', customType: 'po-child-report' } };
  expect(await settle(fixture({ entries: [report] }))).not.toBe('passive-only');
});

it('requires a matching durable settlement and ignores aborted hooks', async () => {
  const side = completion(async () => reply(['keep_default']));
  const f = fixture({ completion: side });
  expect(await f.wake.settled({ runId: 'run' })).toBe('no-record');
  saveSettle(f, 'run', ['1']);
  expect(await f.wake.settled({ runId: 'older' })).toBe('no-record');
  expect(await f.wake.settled({ runId: 'run', aborted: true })).toBe('no-record');
  expect(await f.reopen().recover()).toBe('deferred');
  expect(f.admit).not.toHaveBeenCalled();
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
});

it('does not recover a pre-upgrade immediate check-in intent', async () => {
  const side = completion(async () => reply(['keep_default']));
  const f = fixture({ completion: side });
  saveSettle(f, 'old', ['1']);
  for (const customType of ['po.wake-intent', 'po.calendar-wake-intent']) {
    f.custom.push({ customType, data: { runId: 'old', requestId: 'wake-old' } });
  }
  expect(await f.wake.recover()).toBe('deferred');
  expect(f.admit).not.toHaveBeenCalled();
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
});

it('delivers only the due tail of 201 timed tasks and preserves the earliest future transition', async () => {
  const records = Array.from({ length: 200 }, (_, index) => ({
    ...routine('Timed ' + index, '1 later'),
    due: false,
    dueAt: NOW + HOUR * 2,
  }));
  const last = { ...routine('Timed 201', '1 soon'), dueAt: NOW + HOUR };
  const f = fixture({ records: [...records, last] });
  expect(await settle(f)).toBe('covered');
  expect(await f.wake.reconcileDeadlines()).toBe('deferred');
  expect(f.schedule).toHaveBeenCalledWith('routine', NOW + ROUTINE_QUIET_MS, false);
  f.state.now += ROUTINE_QUIET_MS;
  const result = await f.wake.due(selfRow({ slot: 'routine' }), async () => true);
  expect(result.retry).toBeUndefined();
  expect(result.nextAt).toBe(NOW + HOUR);
  expect(f.admit).toHaveBeenCalledWith(
    expect.objectContaining({ text: expect.stringContaining('Timed 201') }),
    'followUp',
    expect.any(String),
  );
  await f.reopen().recover();
  expect(f.schedule).toHaveBeenLastCalledWith('routine', NOW + HOUR, true);
});

it('checks fallback coverage and actual coverage across large mixed providers, failing closed on errors', async () => {
  const records = Array.from({ length: 201 }, () => event());
  let other: WakeRecord[] = [];
  const providers: WakeProvider[] = [
    { source: 'many', records: async () => records, readState: async () => ({ fallbackCovered: true }) },
    { source: 'last', records: async () => other },
  ];
  const f = fixture({ providers });
  expect(await settle(f)).toBe('covered');
  expect(f.cancel).toHaveBeenCalledWith('reminder');
  other = [routine('Late', '0'), event({ covers: true })];
  expect(await f.wake.due(selfRow({ slot: 'routine' }), async () => true)).toEqual({ nextAt: NOW + HOUR });
  providers.push({
    source: 'failed',
    records: async () => {
      throw new Error('cannot verify');
    },
  });
  expect(await f.wake.reconcileDeadlines()).toBe('unavailable');
  expect(await f.wake.due(selfRow({ slot: 'routine' }), async () => true)).toEqual({ retry: true });
  expect(f.admit).not.toHaveBeenCalled();
});

it('does not turn an early reminder into an actionable steer during the quiet period', async () => {
  const delivered = vi.fn(async () => {});
  const f = fixture({ records: [{ ...routine('Goal', 'pending'), delivered }] });
  await settle(f);
  const result = await f.wake.due(selfRow({ slot: 'reminder' }), async () => true);
  expect(result.nextAt).toBe(NOW + ROUTINE_QUIET_MS + HOUR);
  expect(f.admit).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
});

it('remembers only admitted lines, reaching gap nine on a natural reminder after restart, never a drain wake', async () => {
  const records = Array.from({ length: 9 }, (_, index) => ({
    ...routine('Gap ' + index, 'open'),
    deliveryKey: String(index),
    delivered: vi.fn(async () => {}),
  }));
  const f = fixture({ records });
  await settle(f);
  expect(records[0]!.delivered).not.toHaveBeenCalled();
  const row = selfRow({ slot: 'routine' });
  await f.wake.due(row, async () => true);
  const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
  expect(text).toContain('1 more due');
  expect(text).toContain('tasks.active()');
  expect(text).toContain('objectives.status()');
  expect(records[8]!.delivered).not.toHaveBeenCalled();
  f.schedule.mockClear();
  const reopened = f.reopen();
  await reopened.recover();
  expect(f.schedule).not.toHaveBeenCalledWith('routine', expect.anything(), expect.anything());
  await reopened.due({ ...row, requestId: 'stale' }, async () => true);
  expect(f.admit).toHaveBeenCalledTimes(1);
  f.state.now += HOUR;
  await reopened.due({ ...row, slot: 'reminder', requestId: 'natural' }, async () => true);
  const next = (f.admit.mock.calls[1] as unknown as [{ text: string }])[0].text;
  expect(next).toContain('Gap 8');
  expect(next).not.toContain('Gap 0');
  for (const entry of records) expect(entry.delivered).toHaveBeenCalledTimes(1);
  f.state.records = [records[8]!];
  await reopened.reconcileDeadlines();
  expect(f.custom.at(-1)?.['data']).toMatchObject({ delivered: [expect.any(String)] });
  f.state.records = [];
  await reopened.reconcileDeadlines();
  expect(f.custom.at(-1)?.['data']).toMatchObject({ delivered: [] });
});

it('pairs only an explicit objective in the exact window and fences a stale definition before admission', async () => {
  const window = { id: 'inbox', start: NOW - HOUR, end: NOW + HOUR };
  let current = false;
  const delivered = vi.fn(async () => {});
  const objective = {
    ...routine('Goal', 'open'),
    source: 'objectives',
    objectiveWindow: window,
    isCurrent: async () => current,
    delivered,
  };
  const task = { ...routine('Linked', '1'), linkedObjectiveWindow: window };
  const other = { ...routine('Other', '1'), linkedObjectiveWindow: { ...window, start: NOW } };
  const f = fixture({
    providers: [
      { source: 'tasks', records: async () => [other, task] },
      { source: 'objectives', records: async () => [objective] },
    ],
  });
  const row = selfRow({ slot: 'routine' });
  await f.wake.due(row, async () => true);
  expect(f.admit).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
  current = true;
  await f.wake.due(row, async () => true);
  const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
  expect(text).toContain('Goal (open) · - Linked (1)');
  expect(text).not.toContain('· - Other');
  expect(delivered).toHaveBeenCalledTimes(1);
});

it('withholds a linked idle steer while waiting or already shown in chat, without blocking other objectives', async () => {
  const window = { id: 'inbox', start: NOW - HOUR, end: NOW + HOUR };
  const delivered = vi.fn(async () => {});
  const objective = { ...routine('Inbox goal', 'pending'), objectiveWindow: window, delivered };
  const unrelated = { ...routine('Other goal', 'pending'), objectiveWindow: { ...window, id: 'other' } };
  const waiting = {
    ...routine('Inbox task', 'pending'),
    due: false,
    waitingObjectiveWindow: window,
    dueAt: window.end,
  };
  const f = fixture({ records: [objective, unrelated, waiting] });
  const row = selfRow({ slot: 'routine' });
  expect((await f.wake.due(row, async () => true)).nextAt).toBe(window.end);
  const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
  expect(text).toContain('Other goal');
  expect(text).not.toContain('Inbox');
  f.state.records = [
    { ...objective, due: false },
    { ...routine('Inbox task', 'pending'), linkedObjectiveWindow: window },
  ];
  await f.wake.due({ ...row, requestId: 'already-delivered' }, async () => true);
  expect(f.admit).toHaveBeenCalledTimes(1);
  expect(delivered).not.toHaveBeenCalled();
});

it('reconciles interrupted acknowledgements without admitting the message twice', async () => {
  const delivered = vi.fn(async () => {}).mockRejectedValueOnce(new Error('disconnected'));
  const f = fixture({ records: [{ ...routine('Goal', 'due'), deliveryKey: 'key', delivered }] });
  const row = selfRow({ slot: 'routine' });
  await expect(f.wake.due(row, async () => true)).rejects.toThrow('disconnected');
  await f.reopen().due(row, async () => true);
  expect(delivered).toHaveBeenCalledTimes(2);
  expect(f.admit).toHaveBeenCalledTimes(1);
});

it('schedules a routine wake a quiet period out, and due routines then cover the reminder', async () => {
  const f = fixture({ records: [routine('Check the inbox', '0/1 today')] });
  expect(await settle(f)).toBe('covered');
  expect(f.schedule).toHaveBeenCalledWith('routine', NOW + ROUTINE_QUIET_MS, false);
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.custom.at(-1)).toMatchObject({ customType: WAKE_ROUTINE_TYPE, data: { at: NOW + ROUTINE_QUIET_MS } });
});

it('withdraws a pending routine wake when a run starts, but not one that already fired', async () => {
  const f = fixture({ records: [routine('Check the inbox', '0/1 today')] });
  await settle(f);
  await f.wake.started();
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith('routine');
  expect(f.custom.at(-1)).toMatchObject({ customType: WAKE_ROUTINE_TYPE, data: {} });
  // Rescheduled from the next settle, so it always fires a full quiet period after the last turn.
  f.state.now = NOW + 5 * 60_000;
  await settle(f, 'run-2');
  expect(f.schedule).toHaveBeenLastCalledWith('routine', f.state.now + ROUTINE_QUIET_MS, false);
  f.state.now += ROUTINE_QUIET_MS;
  await f.wake.due(
    { workspaceId: 'w', sessionId: 's', slot: 'routine', at: f.state.now, requestId: 'routine' },
    async () => true,
  );
  await f.wake.started();
  expect(f.cancel).toHaveBeenCalledTimes(1);
});

it('stops routine wakes until progress, letting the reminder take over', async () => {
  const f = fixture({ records: [routine('Check the inbox', '0/1 today')] });
  expect(await settle(f)).toBe('covered');
  // The routine wake fired and the agent did nothing with it.
  f.state.now = NOW + ROUTINE_QUIET_MS;
  await f.wake.due(
    { workspaceId: 'w', sessionId: 's', slot: 'routine', at: f.state.now, requestId: 'routine' },
    async () => true,
  );
  expect(await settle(f, 'run-2')).toBe('deferred');
  expect(f.schedule.mock.calls.filter(([slot]) => slot === 'routine')).toHaveLength(1);
  // A recorded run is progress, so routine wakes resume.
  f.state.records = [routine('Check the inbox', '1/2 today')];
  f.state.now += HOUR;
  expect(await settle(f, 'run-3')).toBe('covered');
  expect(f.schedule.mock.calls.filter(([slot]) => slot === 'routine')).toHaveLength(2);
});

it('wakes repeatedly at the deadline without either provider', async () => {
  const f = fixture({ noProviders: true });
  expect(await f.wake.recover()).toBe('deferred');
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR, true);
  for (const [index, requestId] of ['wake-first', 'wake-second'].entries()) {
    f.state.now = NOW + (index + 1) * HOUR;
    const result = await f.wake.due(
      { workspaceId: 'w', sessionId: 's', slot: 'reminder', at: f.state.now, requestId },
      async () => true,
    );
    expect(result.nextAt).toBe(f.state.now + HOUR);
    expect(f.admit).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'wake-nudge' }), 'followUp', requestId);
  }
});

it('withdraws a pending routine wake once nothing is due', async () => {
  const f = fixture({ records: [routine('Check the inbox', '0/1 today')] });
  await settle(f);
  f.state.records = [];
  await settle(f, 'run-2');
  expect(f.cancel).toHaveBeenCalledExactlyOnceWith('routine');
});

it('arms the next due time when every due routine already fired', async () => {
  const fired = { ...routine('Check the inbox', '0/1 today'), deliveryKey: 'inbox-1' };
  const f = fixture({ records: [fired] });
  f.custom.push({
    customType: WAKE_ROUTINE_TYPE,
    data: { delivered: [JSON.stringify([fired.source, fired.deliveryKey])], at: NOW, fired: true },
  });
  const wrapAt = NOW + 30 * 60 * 1000;
  f.state.records = [fired, { source: '@agimon-ai/po-task', title: 'Prospect', covers: false, dueAt: wrapAt }];
  await settle(f);
  expect(f.schedule).toHaveBeenCalledWith('routine', wrapAt, false);
});

it('keeps the periodic timer when coverage fails and advances it when covered', async () => {
  const f = fixture({ records: new Error('unknown coverage'), wake: { periodMs: HOUR } });
  const row = { workspaceId: 'w', sessionId: 's', slot: 'reminder' as const, at: NOW, requestId: 'wake-covered' };
  expect(await f.wake.due(row, async () => true)).toEqual({ retry: true });
  f.state.records = [event({ covers: true })];
  expect(await f.wake.due(row, async () => true)).toEqual({ nextAt: NOW + HOUR });
  expect(await f.wake.due(row, async () => false)).toEqual({ retry: true });
  expect(f.admit).not.toHaveBeenCalled();
});

it('defers covered routines without consuming their progress, then admits bounded provider prompts', async () => {
  const due = [
    { ...routine('Check the inbox', '0/1 today'), prompt: `Run task #1. ${'x'.repeat(600)}` },
    { ...routine('Check the queue', '0/1 today'), prompt: '  ' },
  ];
  const f = fixture({ records: due, wake: { periodMs: HOUR } });
  expect(await settle(f)).toBe('covered');
  f.state.now += ROUTINE_QUIET_MS;
  f.state.records = [...due, event({ covers: true })];
  const row = { workspaceId: 'w', sessionId: 's', slot: 'routine' as const, at: f.state.now, requestId: 'routine' };
  const nextAt = f.state.now + HOUR;
  expect(await f.wake.due(row, async () => true)).toEqual({ nextAt });
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.custom.at(-1)).toMatchObject({ data: { fired: false } });

  f.state.now = nextAt;
  f.state.records = due;
  await f.wake.due({ ...row, at: nextAt }, async () => true);
  const text = (f.admit.mock.calls[0] as unknown as [{ text: string }])[0].text;
  expect(text).toContain('Run task #1.');
  expect(text).not.toContain('Check the inbox');
  expect(text).not.toContain('x'.repeat(501));
  expect(text).toContain('Check the queue (0/1 today)');
  expect(text).toContain('within your permissions');
  expect(f.custom.findLast((e) => e['customType'] === WAKE_ROUTINE_TYPE)).toMatchObject({ data: { fired: true } });
});

const selfRow = (patch: Partial<WakeDeadline> = {}): WakeDeadline => ({
  workspaceId: 'w',
  sessionId: 's',
  slot: 'self',
  at: NOW,
  requestId: 'wake-self',
  prompt: '  Check the deploy.  ',
  origin: 'agent',
  profile: null,
  ...patch,
});

it('delivers a planned wake without reading providers and restarts the cadence from delivery', async () => {
  const f = fixture({ records: new Error('provider down') });
  const result = await f.wake.due(selfRow(), async () => true);
  expect(result.settled).toBeDefined();
  const [message, , requestId] = f.admit.mock.calls[0] as unknown as [{ text: string }, string, string];
  expect(message.text.startsWith('Check the deploy.\n')).toBe(true);
  expect(requestId).toBe('wake-self');
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
});

it('drops a planned wake from another profile and retries a busy one with the same request', async () => {
  const f = fixture({ profileName: 'work' });
  expect(await f.wake.due(selfRow({ profile: 'home' }), async () => true)).toEqual({});
  expect(await f.wake.due(selfRow({ profile: 'work' }), async () => false)).toEqual({ retry: true });
  expect(f.admit).not.toHaveBeenCalled();
});

it('holds generic check-ins behind a planned wake but not due routines', async () => {
  const side = completion(async () => reply(['keep_default']));
  const f = fixture({ records: [routine('Post', '0/1')], completion: side });
  f.state.plan = selfRow({ at: NOW + 2 * HOUR });
  expect(await settle(f)).toBe('planned');
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + 3 * HOUR);
  expect(f.schedule).toHaveBeenCalledWith('routine', NOW + ROUTINE_QUIET_MS, false);
  expect(f.admit).not.toHaveBeenCalled();
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
  const reminderRow = { ...selfRow(), slot: 'reminder' as const, requestId: 'wake-r' };
  f.state.records = [];
  expect(await f.wake.due(reminderRow, async () => true)).toEqual({ nextAt: NOW + 3 * HOUR });
});

it('arms a routine for the moment a record becomes due', async () => {
  const f = fixture({ records: [event({ due: false, dueAt: NOW + 5000 }), event({ dueAt: NOW + 9000 })] });
  await settle(f);
  expect(f.schedule).toHaveBeenCalledWith('routine', NOW + 5000, false);
  const routineRow = { ...selfRow(), slot: 'routine' as const };
  expect(await f.wake.due(routineRow, async () => true)).toEqual({ nextAt: NOW + 5000 });
});

const MODEL = { periodMs: HOUR };

it.each([
  [undefined, 'session-provider/current/model', undefined],
  [{ model: 'openai/gpt-5-mini', thinkingLevel: 'medium' as const }, 'openai/gpt-5-mini', 'medium'],
])(
  'uses the host planner model and reasoning when set, otherwise the current model (%j)',
  async (planner, expectedModel, thinkingLevel) => {
    const side = completion(async () => reply(['schedule_wake', { delayMs: 600_000, prompt: ' Check the PR. ' }]));
    const f = fixture({ wake: MODEL, planner, profileName: 'work', completion: side });
    expect(await settle(f)).toBe('planning');
    await vi.waitFor(() => expect(outcomes(f)).toEqual(['planned']));
    expect(f.plan).toHaveBeenCalledWith({
      at: NOW + 600_000,
      prompt: 'Check the PR.',
      origin: 'model',
      profile: 'work',
    });
    expect(side.toolCompletion.complete).toHaveBeenCalledExactlyOnceWith(expectedModel, expect.anything());
    expect((side.toolCompletion.complete.mock.calls[0] as unknown[])[1]).toMatchObject(
      thinkingLevel ? { thinkingLevel } : {},
    );
    expect(f.admit).not.toHaveBeenCalled();
    // The delayed reminder stays armed as the backup.
    expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
  },
);

it('discards a held reply after a newer settle, profile switch or run start', async () => {
  let release!: (value: unknown) => void;
  const held = () => new Promise((resolve) => (release = resolve));
  const f = fixture({ wake: MODEL, completion: completion(held), plannerTimeoutMs: 10_000 });
  expect(await settle(f, 'one')).toBe('planning');
  await vi.waitFor(() => expect(release).toBeDefined());
  const first = release;
  expect(await settle(f, 'two')).toBe('planning');
  await vi.waitFor(() => expect(release).not.toBe(first));
  first(reply(['schedule_wake', { delayMs: 600_000, prompt: 'late' }]));
  await vi.waitFor(() => expect(outcomes(f)).toEqual(['stale']));
  f.state.generation++;
  release(reply(['schedule_wake', { delayMs: 600_000, prompt: 'switched' }]));
  await vi.waitFor(() => expect(outcomes(f)).toEqual(['stale', 'stale']));
  const second = release;
  expect(await settle(f, 'three')).toBe('planning');
  await vi.waitFor(() => expect(release).not.toBe(second));
  await f.wake.started();
  release(reply(['schedule_wake', { delayMs: 600_000, prompt: 'started' }]));
  await vi.waitFor(() => expect(outcomes(f)).toEqual(['stale', 'stale', 'stale']));
  expect(f.plan).not.toHaveBeenCalled();
});

it('leaves only the reminder when the model hangs, misbehaves or cannot be served', async () => {
  const hang = fixture({ wake: MODEL, completion: completion(() => new Promise(() => {})) });
  await settle(hang);
  const twice = fixture({ wake: MODEL, completion: completion(async () => reply(['keep_default'], ['keep_default'])) });
  await settle(twice);
  const late = fixture({
    wake: MODEL,
    completion: completion(async () => reply(['schedule_wake', { delayMs: 2 * HOUR, prompt: 'later' }])),
  });
  await settle(late);
  const side = completion(async () => reply(['keep_default']), false);
  const missing = fixture({ wake: MODEL, completion: side });
  await settle(missing);
  const kept = fixture({ wake: MODEL, completion: completion(async () => reply(['keep_default'])) });
  await settle(kept);
  await vi.waitFor(() => {
    expect(outcomes(hang)).toEqual(['failed']);
    expect(outcomes(twice)).toEqual(['failed']);
    expect(outcomes(late)).toEqual(['failed']);
    expect(outcomes(missing)).toEqual(['unavailable']);
    expect(outcomes(kept)).toEqual(['keep']);
  });
  expect(side.toolCompletion.complete).not.toHaveBeenCalled();
  for (const f of [hang, twice, late, missing, kept]) {
    expect(f.plan).not.toHaveBeenCalled();
    expect(f.admit).not.toHaveBeenCalled();
    expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
  }
});

it('drops a model plan on new input but keeps it through a nudge-only run', async () => {
  const f = fixture();
  await settle(f);
  expect(f.dropModelPlan).toHaveBeenCalledOnce();
  const nudge = fixture({
    entries: [{ id: '1', type: 'message', message: { role: 'custom', customType: 'wake-nudge' } }],
  });
  expect(await settle(nudge)).toBe('nudge-only');
  expect(nudge.dropModelPlan).not.toHaveBeenCalled();
});

it('replays a self wake with the same request when interrupted after admission', async () => {
  const db = await createTestPoDb();
  try {
    const f = fixture();
    const store = await openWakeDeadlines(db);
    const owner = { workspaceId: 'w', sessionId: 's' };
    await store.plan(owner, { at: NOW, prompt: 'Check the deploy', origin: 'agent', profile: null });
    const [row] = await store.due(NOW);
    if (!row) throw new Error('Expected a due self wake');
    f.schedule.mockRejectedValueOnce(new Error('Interrupted before deadline completion'));
    await expect(f.wake.due(row, () => store.current(row))).rejects.toThrow('Interrupted before deadline completion');
    const reopened = await openWakeDeadlines(db);
    const [retry] = await reopened.due(NOW);
    expect(retry).toEqual(row);
    await f.reopen().due(row, () => reopened.current(row));
    await reopened.complete(row);
    expect(f.admit.mock.calls).toHaveLength(2);
    expect(f.admit.mock.calls[1]).toEqual(f.admit.mock.calls[0]);
    expect(await reopened.planned(owner)).toBeUndefined();
  } finally {
    await db.close();
  }
});

it('does not deliver or complete a picked-up self wake after an explicit replacement', async () => {
  const db = await createTestPoDb();
  try {
    const f = fixture();
    const store = await openWakeDeadlines(db);
    const owner = { workspaceId: 'w', sessionId: 's' };
    await store.plan(owner, { at: NOW, prompt: 'Old wake', origin: 'agent', profile: null });
    const [picked] = await store.due(NOW);
    expect(picked).toBeDefined();
    await store.plan(owner, { at: NOW + HOUR, prompt: 'Replacement', origin: 'agent', profile: null });
    const replacement = await store.planned(owner);
    expect(replacement?.requestId).not.toBe(picked!.requestId);
    expect(await f.reopen().due(picked!, () => store.current(picked!))).toEqual({ retry: true });
    await store.complete(picked!);
    expect(f.admit).not.toHaveBeenCalled();
    expect(await store.planned(owner)).toMatchObject({ requestId: replacement?.requestId, prompt: 'Replacement' });
  } finally {
    await db.close();
  }
});

it('leaves an explicit wake in place when a held planner reply arrives', async () => {
  const db = await createTestPoDb();
  try {
    let release!: (value: unknown) => void;
    const held = () => new Promise((resolve) => (release = resolve));
    const f = fixture({ wake: MODEL, completion: completion(held), plannerTimeoutMs: 10_000 });
    const store = await openWakeDeadlines(db);
    const owner = { workspaceId: 'w', sessionId: 's' };
    f.plan.mockImplementation((plan) => store.plan(owner, plan));
    expect(await settle(f)).toBe('planning');
    await vi.waitFor(() => expect(release).toBeDefined());
    await store.plan(owner, { at: NOW + HOUR, prompt: 'Explicit wake', origin: 'agent', profile: null });
    release(reply(['schedule_wake', { delayMs: 600_000, prompt: 'Late model reply' }]));
    await vi.waitFor(() => expect(outcomes(f)).toHaveLength(1));
    expect(f.plan).toHaveBeenCalledOnce();
    expect(await store.planned(owner)).toMatchObject({ at: NOW + HOUR, prompt: 'Explicit wake', origin: 'agent' });
  } finally {
    await db.close();
  }
});

it('journals each delivery outcome without the nudge text', async () => {
  const f = fixture({ profileName: 'work' });
  await f.wake.due(selfRow({ profile: 'home' }), async () => true);
  await f.wake.due(selfRow({ profile: 'work' }), async () => true);
  expect(outcomes(f)).toEqual(['discarded-profile', 'delivered']);
  expect(JSON.stringify(f.custom)).not.toContain('Check the deploy');
});

it('gives pending setup strict precedence over fallbackCovered in any provider order and deduplicates setup', async () => {
  const covering: WakeProvider = {
    source: 'provider-a',
    records: async () => [],
    readState: async () => ({ fallbackCovered: true }),
  };
  const needsSetup: WakeProvider = {
    source: 'provider-b',
    records: async () => [],
    readState: async () => ({
      fallbackCovered: false,
      setup: { key: 'setup:v1', lines: ['Reconcile standing routines from playbook.'] },
    }),
  };

  for (const order of [
    [covering, needsSetup],
    [needsSetup, covering],
  ]) {
    const f = fixture({ providers: order });
    const first = await f.wake.due(
      { workspaceId: 'w', sessionId: 's', slot: 'reminder', at: NOW, requestId: 'req-1' },
      async () => true,
    );
    expect(first).toEqual({ nextAt: NOW + HOUR, settled: expect.any(Promise) });
    expect(f.admit).toHaveBeenCalledTimes(1);
    expect(f.admit).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('Reconcile standing routines from playbook.'),
      }),
      'followUp',
      'req-1',
    );

    // Re-running with the same setup key must not re-send setup (covering provider now suppresses fallback).
    await f.wake.due(
      { workspaceId: 'w', sessionId: 's', slot: 'reminder', at: NOW + 60_000, requestId: 'req-2' },
      async () => true,
    );
    expect(f.admit).toHaveBeenCalledTimes(1);
  }
});

it('suppresses generic reminder and skips planWake when fallbackCovered is true, while delivering explicit custom prompt', async () => {
  const covered: WakeProvider = {
    source: 'replacement-provider',
    records: async () => [],
    readState: async () => ({ fallbackCovered: true }),
  };

  // Generic default profile: reminder cancelled, planner skipped.
  const generic = fixture({
    providers: [covered],
    completion: completion(async () => reply(['schedule_wake', { delayMs: 600_000, prompt: 'no' }])),
  });
  expect(await settle(generic)).toBe('covered');
  expect(generic.cancel).toHaveBeenCalledWith('reminder');
  expect(generic.schedule).not.toHaveBeenCalledWith('reminder', expect.anything());
  expect(generic.plan).not.toHaveBeenCalled();

  // Explicit custom prompt: reminder delivered without invoking planWake.
  const customPrompt = fixture({
    providers: [covered],
    wake: { periodMs: HOUR, prompt: 'Run evening summary.' },
    completion: completion(async () => reply(['schedule_wake', { delayMs: 600_000, prompt: 'no' }])),
  });
  expect(await settle(customPrompt)).toBe('covered');
  expect(customPrompt.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
  expect(customPrompt.plan).not.toHaveBeenCalled();
  await customPrompt.wake.due(
    { workspaceId: 'w', sessionId: 's', slot: 'reminder', at: NOW + HOUR, requestId: 'req-custom' },
    async () => true,
  );
  expect(customPrompt.admit).toHaveBeenCalledTimes(1);
  expect(customPrompt.admit).toHaveBeenCalledWith(
    expect.objectContaining({
      text: expect.stringContaining('Run evening summary.'),
    }),
    'followUp',
    'req-custom',
  );
});

it('arms overrun after soon delivery via nextAt and fences reconcileDeadlines across active turns', async () => {
  const windowEnd = NOW + 30 * 60_000;
  let records: WakeRecord[] = [
    {
      source: '@agimon-ai/po-task',
      title: 'Ship release',
      covers: false,
      due: true,
      dueAt: windowEnd,
      progress: '1 soon',
      line: '- #1 Ship release (due soon)',
      prompt: 'Review task #1 (Ship release).',
    },
  ];
  const provider: WakeProvider = {
    source: '@agimon-ai/po-task',
    records: async () => records,
    readState: async () => ({ fallbackCovered: false }),
  };
  const f = fixture({ providers: [provider] });
  const delivery = await f.wake.due(
    { workspaceId: 'w', sessionId: 's', slot: 'routine', at: NOW, requestId: 'req-soon' },
    async () => true,
  );
  expect(delivery.nextAt).toBe(windowEnd);

  // Active turn defers reconcileDeadlines until turnEnded, without wedging.
  f.schedule.mockClear();
  f.wake.turnStarted();
  await f.wake.reconcileDeadlines();
  expect(f.schedule).not.toHaveBeenCalled();
  records = [
    {
      source: '@agimon-ai/po-task',
      title: 'Next routine',
      covers: false,
      dueAt: NOW + 2 * HOUR,
      line: '- #2 Next routine',
    },
  ];
  f.wake.turnEnded();
  await vi.waitFor(() => expect(f.schedule).toHaveBeenCalledWith('routine', NOW + 2 * HOUR, false));
});

it('emits privacy-safe telemetry with zero prompt or task text leaks', async () => {
  const events: unknown[] = [];
  const telemetry: WakeTelemetry = {
    decision: (event) => {
      events.push({ kind: 'decision', ...event });
    },
    delivery: (event) => {
      events.push({ kind: 'delivery', ...event });
    },
    planner: (event) => {
      events.push({ kind: 'planner', ...event });
    },
    shutdown: async () => undefined,
  };
  const f = fixture({
    wake: { periodMs: HOUR, prompt: 'TOP_SECRET_PROMPT_TEXT' },
    records: [routine('SECRET_TASK_TITLE', '1 0')],
    telemetry,
  });
  await settle(f);
  await f.wake.due(
    { workspaceId: 'w', sessionId: 's', slot: 'routine', at: NOW, requestId: 'req-telemetry' },
    async () => true,
  );
  expect(events.length).toBeGreaterThan(0);
  const serialized = JSON.stringify(events);
  expect(serialized).not.toContain('TOP_SECRET_PROMPT_TEXT');
  expect(serialized).not.toContain('SECRET_TASK_TITLE');
});

it('createWakeTelemetry records bounded attributes and shuts down cleanly', async () => {
  const debug = vi.fn();
  const shutdown = vi.fn(async () => undefined);
  const sink = createWakeTelemetry({
    env: { PO_LOG_LEVEL: 'debug' },
    telemetryFactory: async () =>
      ({
        backend: 'logsink',
        enabled: true,
        logger: {
          trace: vi.fn(),
          debug,
          info: vi.fn(),
          warn: vi.fn(),
          error: vi.fn(),
          fatal: vi.fn(),
          getTraceContext: vi.fn(() => ({})),
          flush: vi.fn(async () => undefined),
          shutdown: vi.fn(async () => undefined),
        },
        flush: vi.fn(async () => undefined),
        shutdown,
      }) as never,
  });
  const sample = {
    slot: 'reminder' as const,
    outcome: 'fallback-suppressed',
    reason: 'provider-fallback-covered',
    dueCount: 0,
    coveredCount: 0,
    fallbackSuppressed: true,
  };
  sink.decision(sample);
  sink.delivery({ ...sample, outcome: 'delivered' });
  sink.planner({ ...sample, outcome: 'planned' });
  await vi.waitFor(() => expect(debug).toHaveBeenCalledTimes(3));
  await sink.shutdown?.();
  expect(debug.mock.calls.map(([name]) => name)).toEqual([
    WAKE_TELEMETRY_EVENT.decision,
    WAKE_TELEMETRY_EVENT.delivery,
    WAKE_TELEMETRY_EVENT.planner,
  ]);
  expect(debug.mock.calls[0]?.[1]).toMatchObject({
    attributes: expect.objectContaining({
      'wake.outcome': 'fallback-suppressed',
      'wake.fallback_suppressed': true,
    }),
  });
  expect(shutdown).toHaveBeenCalledOnce();
});

const rowFor = (slot: WakeDeadline['slot'], requestId = `req-${slot}`): WakeDeadline => ({
  workspaceId: 'w',
  sessionId: 's',
  slot,
  at: NOW,
  requestId,
  ...(slot === 'self' ? { prompt: 'Check the deploy', origin: 'agent' as const, profile: undefined } : {}),
});

it('evaluates reminder no-op silently, schedules next horizon, and leaves setups untouched', async () => {
  const evaluator = vi.fn();
  const f = fixture({
    telemetry: { decision: vi.fn(), delivery: vi.fn(), planner: vi.fn(), evaluator, shutdown: async () => undefined },
    providers: [
      {
        source: 'cal',
        records: async () => [event()],
        readState: async () => ({ setup: { key: 'v1', lines: ['- Connect calendar'] } }),
      },
    ],
    evaluate: async () => ({
      status: 'no-op',
      decision: { shouldAct: false, action: null },
      syncedCursor: 1 as ParentContextCursor,
      turnsUsed: 2,
    }),
  });
  const result = await f.wake.due(rowFor('reminder'), async () => true);
  expect(result).toEqual({ nextAt: NOW + HOUR });
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.custom.some((entry) => entry['customType'] === 'po.wake-setup')).toBe(false);
  expect(outcomes(f)).toContain('no-op');
  expect(evaluator).toHaveBeenCalledWith(expect.objectContaining({ slot: 'reminder', outcome: 'no-op', turnsUsed: 2 }));
});

it('evaluates reminder act once with initiative details and acknowledges included setups', async () => {
  const f = fixture({
    providers: [
      {
        source: 'cal',
        records: async () => [event()],
        readState: async () => ({ setup: { key: 'v1', lines: ['- Connect calendar'] } }),
      },
    ],
    evaluate: async () => ({
      status: 'act',
      decision: { shouldAct: true, action: 'Offer to check the calendar.', thought: 'Calendar check is due.' },
      syncedCursor: 1 as ParentContextCursor,
    }),
  });
  const result = await f.wake.due(rowFor('reminder', 'rem-1'), async () => true);
  expect(result.nextAt).toBe(NOW + HOUR);
  expect(f.admit).toHaveBeenCalledTimes(1);
  expect(f.admit).toHaveBeenCalledWith(
    {
      type: 'wake-nudge',
      text: 'Offer to check the calendar.',
      display: true,
      details: {
        initiative: { kind: 'wake', slot: 'reminder', thought: 'Calendar check is due.' },
      },
    },
    'followUp',
    'rem-1',
  );
  expect(f.custom.find((entry) => entry['customType'] === 'po.wake-setup')?.['data']).toMatchObject({
    keys: { cal: 'v1' },
  });
});

it.each([
  'settings',
  'fork_service',
  'config',
  'intelligence_engine',
  'intelligence_authority',
  'packet',
  'snapshot',
  'fork_open',
  'fork_attach',
  'evaluation',
  'provider',
] as const)('reports the %s failure stage and reason in telemetry and the journal', async (failureStage) => {
  const evaluator = vi.fn();
  const f = fixture({
    records: [event()],
    telemetry: { decision: vi.fn(), delivery: vi.fn(), planner: vi.fn(), evaluator, shutdown: async () => undefined },
    evaluate: async () => ({ status: 'unavailable', reason: 'provider_error', failureStage }),
  });
  await f.wake.due(rowFor('reminder'), async () => true);
  expect(evaluator).toHaveBeenCalledWith(expect.objectContaining({ failureStage, failureReason: 'provider_error' }));
  expect(f.custom.map((entry) => entry['data'])).toContainEqual(
    expect.objectContaining({ disposition: 'failed', failureStage, failureReason: 'provider_error' }),
  );
});

it('reports a thrown evaluator as a dispatch failure and a stage-less failure as unknown', async () => {
  for (const [evaluate, expected] of [
    [
      async () => {
        throw new Error('private detail');
      },
      { disposition: 'failed', failureStage: 'dispatch', failureReason: 'unavailable' },
    ],
    [async () => ({ status: 'unavailable', reason: 'unavailable' }) as const, { disposition: 'unknown' }],
  ] as const) {
    const f = fixture({ records: [event()], evaluate });
    await f.wake.due(rowFor('reminder'), async () => true);
    expect(f.custom.map((entry) => entry['data'])).toContainEqual(expect.objectContaining(expected));
    expect(JSON.stringify(f.custom)).not.toContain('private detail');
  }
});

it('retries transient evaluator failures boundedly for reminder without sending raw nudges, then defers', async () => {
  const f = fixture({
    records: [event()],
    maxEvaluationRetries: 2,
    evaluate: async () => ({ status: 'unavailable', reason: 'timeout' }),
  });
  const row = rowFor('reminder', 'rem-retry');
  expect(await f.wake.due(row, async () => true)).toEqual({ retry: true });
  expect(await f.wake.due(row, async () => true)).toEqual({ retry: true });
  expect(await f.wake.due(row, async () => true)).toEqual({ nextAt: NOW + HOUR });
  expect(f.admit).not.toHaveBeenCalled();
  expect(outcomes(f)).toContain('eval-deferred');
});

it('defers routine no-op by ROUTINE_QUIET_MS without marking fired, delivered, or acknowledged', async () => {
  const delivered = vi.fn(async () => undefined);
  const f = fixture({
    records: [{ ...routine('Morning review', 'due'), deliveryKey: 'k1', delivered }],
    evaluate: async () => ({ status: 'no-op', decision: { shouldAct: false, action: null } }),
  });
  const result = await f.wake.due(rowFor('routine', 'rout-noop'), async () => true);
  expect(result).toEqual({ nextAt: NOW + ROUTINE_QUIET_MS });
  expect(f.admit).not.toHaveBeenCalled();
  expect(delivered).not.toHaveBeenCalled();
  const journaled = f.custom.findLast((entry) => entry['customType'] === WAKE_ROUTINE_TYPE)?.['data'] as Record<
    string,
    unknown
  >;
  expect(journaled).toMatchObject({ fired: false, at: NOW + ROUTINE_QUIET_MS, delivered: [] });
});

it('keeps routineAdmission scoped to admission and preserves awaitingAck and delivered acks', async () => {
  const delivered = vi.fn(async () => undefined);
  let cancelCalledDuringEval = false;
  const f = fixture({
    records: [{ ...routine('Morning review', 'due'), deliveryKey: 'k1', delivered }],
    evaluate: async () => {
      await f.wake.started();
      cancelCalledDuringEval = f.cancel.mock.calls.length > 0;
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Run the morning review.' },
        syncedCursor: 2 as ParentContextCursor,
      };
    },
  });
  f.custom.push({
    type: 'custom',
    customType: WAKE_ROUTINE_TYPE,
    data: { fired: false, at: NOW + ROUTINE_QUIET_MS, delivered: [] },
  });
  await f.wake.due(rowFor('routine', 'rout-act'), async () => true);
  expect(cancelCalledDuringEval).toBe(true);
  expect(delivered).toHaveBeenCalledTimes(1);
  const routineEntries = f.custom
    .filter((entry) => entry['customType'] === WAKE_ROUTINE_TYPE)
    .map((entry) => entry['data'] as Record<string, unknown>)
    .filter((entry) => entry['requestId'] === 'rout-act');
  expect(routineEntries[0]).toMatchObject({ fired: true, requestId: 'rout-act', awaitingAck: expect.any(Array) });
  expect(routineEntries[1]).toMatchObject({ fired: true, requestId: 'rout-act' });
  expect(routineEntries[1]?.['awaitingAck']).toBeUndefined();
});

it('consumes self no-op without admitting or altering backup reminder cadence', async () => {
  const f = fixture({
    evaluate: async () => ({ status: 'no-op', decision: { shouldAct: false, action: null } }),
  });
  const result = await f.wake.due(rowFor('self', 'self-noop'), async () => true);
  expect(result).toEqual({});
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.schedule).not.toHaveBeenCalled();
  expect(f.cancel).not.toHaveBeenCalled();
  expect(outcomes(f)).toContain('no-op');
});

it('preserves self origin, passes verify predicate to admission.submit, and restarts reminder cadence', async () => {
  const authorize = vi.fn(async () => true);
  const submit = vi.fn(async (_msg, _id, verify?: () => Promise<boolean>) => {
    expect(await verify?.()).toBe(true);
    return { settled: new Promise<void>(() => {}) };
  });
  const f = fixture({
    admission: { authorize, submit },
    evaluate: async () => ({
      status: 'act',
      decision: { shouldAct: true, action: 'Share the deploy status.', thought: 'Planned check-in.' },
      syncedCursor: 3 as ParentContextCursor,
      verifyFresh: async () => true,
    }),
  });
  await f.wake.due(rowFor('self', 'self-act'), async () => true);
  expect(authorize).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(
    {
      type: 'wake-nudge',
      text: 'Share the deploy status.',
      display: true,
      details: {
        origin: 'agent',
        initiative: { kind: 'wake', slot: 'self', origin: 'agent', thought: 'Planned check-in.' },
      },
    },
    'self-act',
    expect.any(Function),
  );
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + HOUR);
});

it('aborts handoff without admitting when verifyFresh returns false', async () => {
  const f = fixture({
    evaluate: async () => ({
      status: 'act',
      decision: { shouldAct: true, action: 'Stale recommendation.' },
      syncedCursor: 3 as ParentContextCursor,
      verifyFresh: async () => false,
    }),
  });
  const result = await f.wake.due(rowFor('self', 'self-stale'), async () => true);
  expect(result).toEqual({ retry: true });
  expect(f.admit).not.toHaveBeenCalled();
  expect(f.schedule).not.toHaveBeenCalled();
});

it.each(['reminder', 'routine'] as const)(
  'gives a %s check that keeps being superseded a limited number of retries, also when every check reopens the session',
  async (slot) => {
    const { db, store } = await openOpportunityStore();
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-loop-' + slot };
    try {
      const evaluate = vi.fn(async () => ({ status: 'superseded', reason: 'superseded' }) as const);
      const check = () => {
        // A sleeping assistant gets a new wake service for every check, so nothing in memory can count.
        const f = fixture({ records: [routine('Morning review', 'due')], opportunities: store, owner, evaluate });
        return f.wake.due(rowFor(slot, 'looping'), async () => true);
      };
      const results = [];
      while (results.length < 20 && (results.length === 0 || 'retry' in results.at(-1)!)) results.push(await check());
      expect(results[0]).toMatchObject({ retry: true, nextAt: expect.any(Number) });
      expect(results.length).toBeLessThan(10);
      expect(results.at(-1)).toEqual({ nextAt: NOW + (slot === 'routine' ? ROUTINE_QUIET_MS : HOUR) });
    } finally {
      await db.close();
    }
  },
);

it('handles superseded and transient terminal failures for self without clobbering replacements', async () => {
  const f = fixture({
    maxEvaluationRetries: 1,
    evaluate: async (req) => {
      if (req.row.requestId === 's-sup') return { status: 'superseded', reason: 'superseded' };
      if (req.row.requestId === 's-rev') return { status: 'superseded', reason: 'revoked' };
      return { status: 'unavailable', reason: 'provider_error' };
    },
  });
  expect(await f.wake.due(rowFor('self', 's-sup'), async () => true)).toEqual({});
  expect(await f.wake.due(rowFor('self', 's-rev'), async () => true)).toEqual({ retry: true });
  expect(await f.wake.due(rowFor('self', 's-fail'), async () => true)).toEqual({ retry: true });
  expect(await f.wake.due(rowFor('self', 's-fail'), async () => true)).toEqual({});
  expect(f.admit).not.toHaveBeenCalled();
  expect(outcomes(f)).toContain('eval-failed');
});

it('treats thrown evaluator errors as transient unavailable without sending raw nudges', async () => {
  const f = fixture({
    records: [routine('Morning review', 'due')],
    evaluate: async () => {
      throw new Error('boom');
    },
  });
  const result = await f.wake.due(rowFor('routine', 'r-boom'), async () => true);
  expect(result).toEqual({ retry: true });
  expect(f.admit).not.toHaveBeenCalled();
  const entry = f.custom.find((e) => e['customType'] === 'po.wake-outcome')?.['data'] as Record<string, unknown>;
  expect(entry).toMatchObject({ kind: 'evaluator', slot: 'routine', status: 'unavailable' });
  expect(JSON.stringify(entry)).not.toContain('boom');
});

async function openOpportunityStore(random: () => number = () => 0.5) {
  const db = await createTestPoDb();
  const ns = db.namespace(migration.prefix, { ownerPackage: '@agimon-ai/po-wake' });
  await ns.migrate(migration.migrations, models);
  return {
    db,
    store: bindWakeOpportunityStore(scopedNamespace(ns), { random }),
  };
}

function makeOpportunity(overrides: Partial<WakeOpportunityMetadata> = {}): WakeOpportunityMetadata {
  return {
    ownerPrincipal: canonicalizeWakeOwnerPrincipal('https://auth.example', 'alice'),
    partitionKey: 'part-alice-1',
    entityIds: [{ namespace: 'evidence', id: 'task-42' }],
    window: { start: NOW, end: NOW + HOUR },
    proposedOutcome: 'notify',
    evidenceRevision: 'rev-1',
    eligibleAt: NOW,
    expiresAt: NOW + HOUR,
    ...overrides,
  };
}

it('registers, reserves, submits, deduplicates, and acknowledges opportunities with canonical identity', async () => {
  const { db, store } = await openOpportunityStore();
  try {
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-1' };
    const opportunity = makeOpportunity();
    const expectedIdentity = await deriveOpportunityIdentity({
      sessionId: owner.sessionId,
      partitionKey: opportunity.partitionKey,
      entityIds: opportunity.entityIds,
      window: opportunity.window,
      proposedOutcome: opportunity.proposedOutcome,
      evidenceRevision: opportunity.evidenceRevision,
    });
    let resolveSettled!: () => void;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    const f = fixture({
      records: [routine('Morning review', 'due')],
      owner,
      opportunities: store,
      evaluate: async () => ({
        status: 'act',
        decision: {
          shouldAct: true,
          urgency: 'normal',
          reason: 'Task due soon',
          action: 'Review task 42',
        },
        syncedCursor: 0 as ParentContextCursor,
        opportunity,
      }),
    });
    f.admit.mockResolvedValue({ requestId: 'r', settled });

    const first = await f.wake.due(rowFor('routine', 'r-opp-1'), async () => true);
    expect(first.settled).toBe(settled);
    expect(f.admit).toHaveBeenCalledOnce();
    expect((f.admit.mock.calls[0] as unknown[] | undefined)?.[2]).toBe(expectedIdentity.idempotencyKey);

    const submitted = await store.get(owner, expectedIdentity.itemId);
    expect(submitted?.status).toBe('submitted');
    expect(submitted?.ownerPrincipal).toBe(opportunity.ownerPrincipal);

    resolveSettled();
    await vi.waitFor(async () => {
      expect((await store.get(owner, expectedIdentity.itemId))?.status).toBe('acknowledged');
    });

    // Re-evaluating the same canonical opportunity must NOT re-alert.
    const second = await f.wake.due(rowFor('routine', 'r-opp-2'), async () => true);
    expect(second.settled).toBeUndefined();
    expect(f.admit).toHaveBeenCalledOnce();
  } finally {
    await db.close();
  }
});

it('fails closed when active/waiting/unknown and enforces atomic cooldown and daily budget', async () => {
  const { db, store } = await openOpportunityStore();
  try {
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-budget' };
    let currentTime = NOW;
    let activeOrWaiting = true;
    let revCounter = 0;

    const f = fixture({
      records: [routine('Morning review', 'due')],
      owner,
      opportunities: store,
      now: () => currentTime,
      readExecutionState: async () => ({
        isIdle: !activeOrWaiting,
        hasPendingMessages: false,
        awaitingInput: false,
        pendingApprovalCount: 0,
      }),
      evaluate: async () => ({
        status: 'act',
        decision: {
          shouldAct: true,
          urgency: 'normal',
          reason: 'Proactive check',
          action: `Check item ${revCounter}`,
        },
        syncedCursor: 0 as ParentContextCursor,
        opportunity: makeOpportunity({
          evidenceRevision: `rev-${revCounter}`,
          eligibleAt: currentTime,
          expiresAt: currentTime + 24 * HOUR,
        }),
      }),
    });

    // Active / waiting / unknown probe -> refused without admitting.
    const blocked = await f.wake.due(rowFor('routine', 'r-b-0'), async () => true);
    expect(blocked.settled).toBeUndefined();
    expect(f.admit).not.toHaveBeenCalled();

    // Idle & clear -> allowed once, then cooldown blocks the next initiative inside 30m.
    activeOrWaiting = false;
    const first = await f.wake.due(rowFor('routine', 'r-b-1'), async () => true);
    expect(first.settled).toBeDefined();
    expect(f.admit).toHaveBeenCalledTimes(1);

    revCounter += 1;
    f.custom.length = 0;
    currentTime += UNSOLICITED_COOLDOWN_MS - 1_000;
    const cooldownBlocked = await f.wake.due(rowFor('routine', 'r-b-2'), async () => true);
    expect(cooldownBlocked.settled).toBeUndefined();
    expect(cooldownBlocked.nextAt).toBeDefined();
    expect(f.admit).toHaveBeenCalledTimes(1);

    // Exhaust remaining daily cap (3 total within 24h), then 4th is blocked.
    for (let i = 1; i < UNSOLICITED_DAILY_MAX; i += 1) {
      revCounter += 1;
      f.custom.length = 0;
      currentTime += UNSOLICITED_COOLDOWN_MS + 1_000;
      const res = await f.wake.due(rowFor('routine', `r-b-ok-${i}`), async () => true);
      expect(res.settled).toBeDefined();
    }
    expect(f.admit).toHaveBeenCalledTimes(UNSOLICITED_DAILY_MAX);

    revCounter += 1;
    f.custom.length = 0;
    currentTime += UNSOLICITED_COOLDOWN_MS + 1_000;
    const capBlocked = await f.wake.due(rowFor('routine', 'r-b-cap'), async () => true);
    expect(capBlocked.settled).toBeUndefined();
    expect(capBlocked.nextAt).toBeDefined();
    expect(f.admit).toHaveBeenCalledTimes(UNSOLICITED_DAILY_MAX);
  } finally {
    await db.close();
  }
});

it('never falls back to followUp on stale, unknown or unsupported waits even without an opportunity store', async () => {
  const wait = { isIdle: true, hasPendingMessages: false, awaitingInput: true, pendingApprovalCount: 0 };
  const scope = {
    supported: true,
    isolatedFromPendingApprovals: true,
    blockedTaskIds: ['1'],
    eligibleUnblockedTaskIds: ['2'],
    frozenPendingApprovalIds: [],
    frozenPendingFeedbackIds: ['f'],
    attestationRevision: '1',
    attestedAt: NOW,
    maxStaleMs: 5000,
  };
  for (const state of [
    undefined,
    wait,
    { ...wait, scopedWaitAdmission: scope },
    { ...wait, scopedWaitAdmission: { ...scope, attestedAt: NOW - 5000 } },
    { ...wait, scopedWaitAdmission: { ...scope, eligibleUnblockedTaskIds: ['1'] } },
    { ...wait, pendingApprovalCount: 1, scopedWaitAdmission: scope },
  ]) {
    const submit = vi.fn(async () => false as const);
    const f = fixture({
      records: [routine('Morning review', 'due')],
      readExecutionState: async () => state,
      ...(state &&
      'scopedWaitAdmission' in state &&
      state.scopedWaitAdmission === scope &&
      state.pendingApprovalCount === 0
        ? {}
        : {
            admission: { authorize: async () => true, submit, submitScoped: submit },
          }),
      evaluate: async () => ({
        status: 'act',
        decision: { shouldAct: true, action: 'Review.' },
        syncedCursor: 0 as ParentContextCursor,
        opportunity: makeOpportunity({ due: true }),
      }),
    });
    expect(await f.wake.due(rowFor('routine', 'wait'), async () => true)).toEqual({ retry: true });
    expect(f.admit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  }
});

it('keeps due work moving while a question waits for the person, and nothing else', async () => {
  const { db, store } = await openOpportunityStore();
  try {
    const run = async (due: boolean, busy: boolean) => {
      const submitScoped = vi.fn(async () => ({ settled: Promise.resolve() }));
      const submit = vi.fn(async () => false as const);
      const f = fixture({
        records: [routine('Morning review', 'due')],
        owner: { workspaceId: 'ws-1', sessionId: 'sess-' + String(due) + String(busy) },
        opportunities: store,
        admission: { authorize: async () => true, submitScoped, submit },
        readExecutionState: async () => ({
          isIdle: !busy,
          hasPendingMessages: false,
          awaitingInput: true,
          pendingApprovalCount: 0,
          scopedWaitAdmission: {
            supported: true,
            isolatedFromPendingApprovals: true,
            blockedTaskIds: ['1'],
            eligibleUnblockedTaskIds: ['2'],
            frozenPendingApprovalIds: [],
            frozenPendingFeedbackIds: ['f'],
            attestationRevision: 'a',
            attestedAt: NOW,
            maxStaleMs: 5000,
          },
        }),
        evaluate: async () => ({
          status: 'act',
          decision: { shouldAct: true, action: 'Start the review.' },
          syncedCursor: 0 as ParentContextCursor,
          opportunity: makeOpportunity(due ? { due } : {}),
        }),
      });
      await f.wake.due(rowFor('routine', 'r-' + String(due) + String(busy)), async () => true);
      expect(f.admit).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      return submitScoped.mock.calls.length;
    };
    expect(await run(true, false)).toBe(1);
    expect(await run(true, true)).toBe(0);
    expect(await run(false, false)).toBe(0);
  } finally {
    await db.close();
  }
});

it('releases opportunity reservations when admission refuses submission', async () => {
  const { db, store } = await openOpportunityStore();
  try {
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-refuse' };
    const opportunity = makeOpportunity({ evidenceRevision: 'rev-refuse' });
    const identity = await deriveOpportunityIdentity({
      sessionId: owner.sessionId,
      partitionKey: opportunity.partitionKey,
      entityIds: opportunity.entityIds,
      window: opportunity.window,
      proposedOutcome: opportunity.proposedOutcome,
      evidenceRevision: opportunity.evidenceRevision,
    });
    const admission: WakeAdmission = {
      authorize: async () => true,
      submit: vi.fn(async () => false as const),
    };
    const f = fixture({
      records: [routine('Morning review', 'due')],
      owner,
      opportunities: store,
      admission,
      evaluate: async () => ({
        status: 'act',
        decision: {
          shouldAct: true,
          urgency: 'normal',
          reason: 'Ready',
          action: 'Act once',
        },
        syncedCursor: 0 as ParentContextCursor,
        opportunity,
      }),
    });
    expect(await f.wake.due(rowFor('routine', 'r-refuse'), async () => true)).toEqual({});
    expect((await store.get(owner, identity.itemId))?.status).toBe('eligible');
  } finally {
    await db.close();
  }
});

it('persists transient retries with bounded backoff, stops on exhaustion and revocation, and replays acks on recover', async () => {
  const { db, store } = await openOpportunityStore(() => 0.5);
  try {
    const owner = { workspaceId: 'ws-1', sessionId: 'sess-retry' };
    const f = fixture({
      records: [routine('Morning review', 'due')],
      owner,
      opportunities: store,
      evaluate: async (req) => {
        if (req.row.requestId === 's-revoked') return { status: 'superseded', reason: 'revoked' };
        return { status: 'unavailable', reason: 'provider_error' };
      },
    });

    // Revoked authority must NOT retry.
    expect(await f.wake.due(rowFor('self', 's-revoked'), async () => true)).toEqual({});
    const revokedRetry = await store.getRetry(owner, 's-revoked', 's-revoked');
    expect(revokedRetry?.failureClass).toBe('revoked');

    // Transient retries schedule 1m, 5m, 15m backoff and stop after exhaustion.
    const r1 = await f.wake.due(rowFor('self', 's-trans'), async () => true);
    expect(r1.retry).toBe(true);
    expect(r1.nextAt).toBe(NOW + 60_000);
    const r2 = await f.wake.due(rowFor('self', 's-trans'), async () => true);
    expect(r2.retry).toBe(true);
    expect(r2.nextAt).toBe(NOW + 5 * 60_000);
    const r3 = await f.wake.due(rowFor('self', 's-trans'), async () => true);
    expect(r3.retry).toBe(true);
    expect(r3.nextAt).toBe(NOW + 15 * 60_000);
    const r4 = await f.wake.due(rowFor('self', 's-trans'), async () => true);
    expect(r4).toEqual({});

    // Restart recovery idempotently replays pending acknowledgements without re-alerting.
    const pendingOpp = makeOpportunity({ evidenceRevision: 'rev-restart' });
    const pendingId = await deriveOpportunityIdentity({
      sessionId: owner.sessionId,
      partitionKey: pendingOpp.partitionKey,
      entityIds: pendingOpp.entityIds,
      window: pendingOpp.window,
      proposedOutcome: pendingOpp.proposedOutcome,
      evidenceRevision: pendingOpp.evidenceRevision,
    });
    await store.register({
      owner,
      itemId: pendingId.itemId,
      ownerPrincipal: pendingOpp.ownerPrincipal,
      partitionKey: pendingId.partitionKey,
      opportunityKey: pendingId.opportunityKey,
      evidenceRevision: pendingId.evidenceRevision,
      eligibleAt: NOW,
      expiresAt: NOW + HOUR,
    });
    const res = await store.reserve({
      owner,
      itemId: pendingId.itemId,
      evidenceRevision: pendingId.evidenceRevision,
      idempotencyKey: pendingId.idempotencyKey,
      now: NOW,
    });
    expect(res.status).toBe('reserved');
    if (res.status === 'reserved') {
      await store.markSubmitted({
        owner,
        itemId: pendingId.itemId,
        evidenceRevision: pendingId.evidenceRevision,
        reservationToken: res.reservationToken,
        idempotencyKey: pendingId.idempotencyKey,
        now: NOW,
      });
    }
    expect((await store.get(owner, pendingId.itemId))?.status).toBe('submitted');

    await f.wake.recover();
    expect((await store.get(owner, pendingId.itemId))?.status).toBe('acknowledged');
    expect(f.admit).not.toHaveBeenCalled();
  } finally {
    await db.close();
  }
});

it('emits correlated cycle/evaluator/admission/delivery spans and sanitized usage', async () => {
  const spans: Array<{
    name: string;
    attributes: Record<string, string | number | boolean | undefined>;
    parent?: string;
    traceparent: string;
  }> = [];
  const evaluatorEvents: Array<Record<string, unknown>> = [];
  const deliveryEvents: Array<Record<string, unknown>> = [];
  let seq = 0;
  let seenEvaluationId: string | undefined;
  const f = fixture({
    telemetry: {
      decision: vi.fn(),
      planner: vi.fn(),
      delivery: (payload) => deliveryEvents.push(payload as unknown as Record<string, unknown>),
      evaluator: (payload) => evaluatorEvents.push(payload as unknown as Record<string, unknown>),
      runInSpan: async (name, attributes, callback, parent) => {
        seq += 1;
        const traceparent = `00-4bf92f3577b34da6a3ce929d0e0e4736-${seq.toString(16).padStart(16, '0')}-01`;
        spans.push({ name, attributes, parent: parent?.traceparent, traceparent });
        return callback({ traceparent });
      },
      shutdown: async () => undefined,
    },
    evaluate: async (request) => {
      seenEvaluationId = request.evaluationId;
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Check inbox' },
        syncedCursor: 1 as ParentContextCursor,
        turnsUsed: 2,
        schemaCorrections: 0,
        freshnessRefreshes: 1,
        usage: {
          inputTokens: 120,
          outputTokens: 30,
          totalTokens: 150,
          cost: 0.0015,
          cacheReadTokens: Number.NaN,
          cacheWriteTokens: -2,
          secret: 'DO_NOT_LEAK',
        } as unknown as NonNullable<Extract<WakeEvaluationResult, { status: 'act' }>['usage']>,
      };
    },
  });

  const row = rowFor('self', 'eval-req-corr-1');
  await f.wake.due(row, async () => true);

  expect(spans.map((s) => s.name)).toEqual([
    'po_wake.cycle',
    'po_wake.evaluator',
    'po_wake.admission',
    'po_wake.delivery',
  ]);
  const cycle = spans[0]!;
  expect(cycle.parent).toBeUndefined();
  const evaluationId = cycle.attributes['wake.evaluation_id'];
  expect(typeof evaluationId).toBe('string');
  expect(evaluationId).toMatch(/^wake-eval-/);
  expect(evaluationId).not.toBe('eval-req-corr-1');
  expect(seenEvaluationId).toBe(evaluationId);
  for (const child of spans.slice(1)) {
    expect(child.parent).toBe(cycle.traceparent);
    expect(child.attributes['wake.evaluation_id']).toBe(evaluationId);
  }

  expect(evaluatorEvents).toHaveLength(1);
  expect(evaluatorEvents[0]).toMatchObject({
    slot: 'self',
    outcome: 'act',
    evaluationId,
    turnsUsed: 2,
    freshnessRefreshes: 1,
    usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150, cost: 0.0015 },
    traceContext: { traceparent: spans[1]!.traceparent },
  });
  expect(JSON.stringify(evaluatorEvents)).not.toContain('DO_NOT_LEAK');

  expect(deliveryEvents).toHaveLength(1);
  expect(deliveryEvents[0]).toMatchObject({
    slot: 'self',
    outcome: 'delivered',
    evaluationId,
    traceContext: { traceparent: spans[3]!.traceparent },
  });
});

it('assigns distinct per-attempt evaluationIds across retries of the same deadline requestId', async () => {
  const seenIds: string[] = [];
  const evalEventIds: string[] = [];
  const admittedRequestIds: string[] = [];
  const f = fixture({
    telemetry: {
      decision: vi.fn(),
      planner: vi.fn(),
      delivery: vi.fn(),
      evaluator: (payload) => {
        if (payload.evaluationId) evalEventIds.push(payload.evaluationId);
      },
      shutdown: async () => undefined,
    },
    evaluate: async (request) => {
      if (request.evaluationId) seenIds.push(request.evaluationId);
      if (seenIds.length === 1) {
        return { status: 'unavailable', reason: 'timeout' };
      }
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Retry check' },
        syncedCursor: 1 as ParentContextCursor,
      };
    },
    admission: {
      authorize: async () => true,
      submit: async (_message, requestId) => {
        admittedRequestIds.push(requestId);
        return { settled: Promise.resolve() };
      },
    },
  });

  const row = rowFor('self', 'deadline-retry-id');
  const first = await f.wake.due(row, async () => true);
  expect(first.retry).toBe(true);
  const second = await f.wake.due(row, async () => true);
  expect(second.settled).toBeDefined();

  expect(seenIds).toHaveLength(2);
  expect(seenIds[0]).not.toBe(row.requestId);
  expect(seenIds[1]).not.toBe(row.requestId);
  expect(seenIds[0]).not.toBe(seenIds[1]);
  expect(evalEventIds).toEqual(seenIds);
  // Admission idempotency key remains deadline-scoped.
  expect(admittedRequestIds).toEqual([row.requestId]);
});

it('resolves adaptive wake period bounds with floor, quarter-max, cap, and fixed legacy rules', () => {
  const MIN = 60_000;
  // Default: max = 1h, min = max(15m floor, 1h / 4) = 15m
  expect(resolveWakePeriodBounds(undefined, undefined)).toEqual({
    minPeriodMs: 15 * MIN,
    maxPeriodMs: 60 * MIN,
  });
  // Larger max: 1/4 of max exceeds safety floor
  expect(resolveWakePeriodBounds(undefined, { maxPeriodMs: 4 * HOUR })).toEqual({
    minPeriodMs: HOUR,
    maxPeriodMs: 4 * HOUR,
  });
  // Smaller max above floor: safety floor wins over 1/4 of max
  expect(resolveWakePeriodBounds(undefined, { maxPeriodMs: 20 * MIN })).toEqual({
    minPeriodMs: 15 * MIN,
    maxPeriodMs: 20 * MIN,
  });
  // Max below safety floor: min is capped at max
  expect(resolveWakePeriodBounds(undefined, { maxPeriodMs: 10 * MIN })).toEqual({
    minPeriodMs: 10 * MIN,
    maxPeriodMs: 10 * MIN,
  });
  // Explicit legacy profile periodMs alone stays fixed
  expect(resolveWakePeriodBounds(undefined, { periodMs: 2 * HOUR })).toEqual({
    minPeriodMs: 2 * HOUR,
    maxPeriodMs: 2 * HOUR,
  });
  // Explicit session override stays fixed even when profile defines adaptive bounds
  expect(resolveWakePeriodBounds({ wakePeriodMs: 2 * HOUR }, { minPeriodMs: 15 * MIN, maxPeriodMs: 4 * HOUR })).toEqual(
    {
      minPeriodMs: 2 * HOUR,
      maxPeriodMs: 2 * HOUR,
    },
  );
  // Explicit min below safety floor is raised to floor; inverted min is capped at max
  expect(resolveWakePeriodBounds(undefined, { minPeriodMs: 5 * MIN, maxPeriodMs: 2 * HOUR })).toEqual({
    minPeriodMs: 15 * MIN,
    maxPeriodMs: 2 * HOUR,
  });
  expect(resolveWakePeriodBounds(undefined, { minPeriodMs: 4 * HOUR, maxPeriodMs: 2 * HOUR })).toEqual({
    minPeriodMs: 2 * HOUR,
    maxPeriodMs: 2 * HOUR,
  });
});

it('clamps valid integer nextWakeMs suggestions and falls back to maxPeriodMs for missing/invalid values', () => {
  const bounds = { minPeriodMs: 15 * 60_000, maxPeriodMs: 2 * HOUR };
  expect(normalizeNextWakeMs(undefined, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(null, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(Number.NaN, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(Number.POSITIVE_INFINITY, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(1800_000.5, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(0, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(-60_000, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs('1800000', bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(5 * 60_000, bounds)).toBe(15 * 60_000);
  expect(normalizeNextWakeMs(5 * HOUR, bounds)).toBe(2 * HOUR);
  expect(normalizeNextWakeMs(45 * 60_000, bounds)).toBe(45 * 60_000);
});

it('passes minPeriodMs/maxPeriodMs into evaluator and applies bounded nextWakeMs for reminder quiet and delivered', async () => {
  const seenPrompts: WakeEvaluationRequest['prompt'][] = [];
  const f = fixture({
    wake: { minPeriodMs: 20 * 60_000, maxPeriodMs: 2 * HOUR },
    evaluate: async (req) => {
      seenPrompts.push(req.prompt);
      if (req.row.requestId === 'rem-quiet-valid') {
        return {
          status: 'no-op',
          decision: { shouldAct: false, action: null, nextWakeMs: 45 * 60_000 },
          syncedCursor: 1 as ParentContextCursor,
        };
      }
      if (req.row.requestId === 'rem-quiet-low') {
        return {
          status: 'no-op',
          decision: { shouldAct: false, action: null, nextWakeMs: 5 * 60_000 },
          syncedCursor: 1 as ParentContextCursor,
        };
      }
      if (req.row.requestId === 'rem-quiet-invalid') {
        return {
          status: 'no-op',
          decision: { shouldAct: false, action: null, nextWakeMs: 1234.5 },
          syncedCursor: 1 as ParentContextCursor,
        };
      }
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Check in now.', nextWakeMs: 30 * 60_000 },
        syncedCursor: 1 as ParentContextCursor,
      };
    },
  });

  expect(await f.wake.due(rowFor('reminder', 'rem-quiet-valid'), async () => true)).toEqual({
    nextAt: NOW + 45 * 60_000,
  });
  expect(await f.wake.due(rowFor('reminder', 'rem-quiet-low'), async () => true)).toEqual({
    nextAt: NOW + 20 * 60_000,
  });
  expect(await f.wake.due(rowFor('reminder', 'rem-quiet-invalid'), async () => true)).toEqual({
    nextAt: NOW + 2 * HOUR,
  });
  const delivered = await f.wake.due(rowFor('reminder', 'rem-act-valid'), async () => true);
  expect(delivered.nextAt).toBe(NOW + 30 * 60_000);
  expect(delivered.settled).toBeDefined();

  for (const prompt of seenPrompts) {
    expect(prompt.minPeriodMs).toBe(20 * 60_000);
    expect(prompt.maxPeriodMs).toBe(2 * HOUR);
    expect(prompt.periodMs).toBe(2 * HOUR);
  }
});

it('applies bounded nextWakeMs on self delivery, preserves fixed legacy bounds, and keeps routine priority/quiet', async () => {
  const seenPrompts: WakeEvaluationRequest['prompt'][] = [];
  const f = fixture({
    wake: { minPeriodMs: 20 * 60_000, maxPeriodMs: 2 * HOUR },
    evaluate: async (req) => {
      seenPrompts.push(req.prompt);
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Run check-in.', nextWakeMs: 9 * HOUR },
        syncedCursor: 1 as ParentContextCursor,
      };
    },
  });

  await f.wake.due(rowFor('self', 'self-bounded'), async () => true);
  expect(f.schedule).toHaveBeenCalledWith('reminder', NOW + 2 * HOUR);
  expect(seenPrompts[0]?.minPeriodMs).toBe(20 * 60_000);
  expect(seenPrompts[0]?.maxPeriodMs).toBe(2 * HOUR);

  const nextTransition = NOW + 10 * 60_000;
  const fRoutine = fixture({
    wake: { minPeriodMs: 20 * 60_000, maxPeriodMs: 2 * HOUR },
    records: [routine('Morning review', 'due'), { ...routine('Follow-up', 'soon'), due: false, dueAt: nextTransition }],
    evaluate: async (req) => {
      if (req.row.requestId === 'rout-noop-invalid') {
        return {
          status: 'no-op',
          decision: { shouldAct: false, action: null, nextWakeMs: 'bad' as unknown as number },
          syncedCursor: 1 as ParentContextCursor,
        };
      }
      if (req.row.requestId === 'rout-noop-long') {
        return {
          status: 'no-op',
          decision: { shouldAct: false, action: null, nextWakeMs: 40 * 60_000 },
          syncedCursor: 1 as ParentContextCursor,
        };
      }
      return {
        status: 'act',
        decision: { shouldAct: true, action: 'Do routine.', nextWakeMs: 90 * 60_000 },
        syncedCursor: 1 as ParentContextCursor,
      };
    },
  });

  expect(await fRoutine.wake.due(rowFor('routine', 'rout-noop-invalid'), async () => true)).toEqual({
    nextAt: NOW + ROUTINE_QUIET_MS,
  });
  expect(await fRoutine.wake.due(rowFor('routine', 'rout-noop-long'), async () => true)).toEqual({
    nextAt: NOW + 40 * 60_000,
  });
  // Routine delivery keeps the next due transition timestamp instead of overriding with nextWakeMs.
  const deliveredRoutine = await fRoutine.wake.due(rowFor('routine', 'rout-act-priority'), async () => true);
  expect(deliveredRoutine.nextAt).toBe(nextTransition);

  // Explicit legacy periodMs alone stays fixed even when evaluator suggests a shorter delay.
  const fLegacy = fixture({
    wake: { periodMs: 2 * HOUR },
    evaluate: async (req) => {
      expect(req.prompt.minPeriodMs).toBe(2 * HOUR);
      expect(req.prompt.maxPeriodMs).toBe(2 * HOUR);
      return {
        status: 'no-op',
        decision: { shouldAct: false, action: null, nextWakeMs: 20 * 60_000 },
        syncedCursor: 1 as ParentContextCursor,
      };
    },
  });
  expect(await fLegacy.wake.due(rowFor('reminder', 'rem-legacy'), async () => true)).toEqual({
    nextAt: NOW + 2 * HOUR,
  });
});

it('describes adaptive wake bounds from core resolveWakePeriodBounds for profile and session overrides', () => {
  expect(describeWake(undefined, undefined, []).period).toEqual({
    ms: HOUR,
    minMs: 15 * 60_000,
    maxMs: HOUR,
    source: 'default',
  });
  expect(describeWake(undefined, { minPeriodMs: HOUR, maxPeriodMs: 6 * HOUR }, []).period).toEqual({
    ms: 6 * HOUR,
    minMs: HOUR,
    maxMs: 6 * HOUR,
    source: 'profile',
  });
  expect(
    describeWake({ wakeMinPeriodMs: 30 * 60_000, wakeMaxPeriodMs: 4 * HOUR }, { periodMs: 6 * HOUR }, []).period,
  ).toEqual({
    ms: 4 * HOUR,
    minMs: 30 * 60_000,
    maxMs: 4 * HOUR,
    source: 'bot',
  });
  expect(
    describeWake({ wakePeriodMs: 2 * HOUR }, { minPeriodMs: 30 * 60_000, maxPeriodMs: 6 * HOUR }, []).period,
  ).toEqual({
    ms: 2 * HOUR,
    minMs: 2 * HOUR,
    maxMs: 2 * HOUR,
    source: 'bot',
  });
});

it('never routes a recovery deadline through the reminder evaluator', async () => {
  const evaluate = vi.fn();
  const f = fixture({ evaluate });
  expect(
    await f.wake.due({ workspaceId: 'w', sessionId: 's', slot: 'recovery', requestId: 'r', at: NOW }, async () => true),
  ).toEqual({ retry: true });
  expect(evaluate).not.toHaveBeenCalled();
  expect(f.admit).not.toHaveBeenCalled();
});

it('reports unchanged obstacles but does not mark healthy idle or approvals as ineffective', async () => {
  for (const [obstacle, reason] of [
    ['untracked', 'repeated-unchanged'],
    ['approval', 'waiting-approval'],
    [undefined, 'healthy-idle'],
  ] as const) {
    const f = fixture({
      records: [event({ obstacle })],
      evaluate: async () => ({ status: 'unchanged', nextDelayMs: HOUR }),
    });
    await f.wake.due({ workspaceId: 'w', sessionId: 's', slot: 'reminder', requestId: 'r', at: NOW }, async () => true);
    expect(f.custom.at(-1)).toMatchObject({ data: { status: 'unchanged', reason } });
    expect(f.admit).not.toHaveBeenCalled();
  }
});
