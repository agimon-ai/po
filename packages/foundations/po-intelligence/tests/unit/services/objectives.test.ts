import { createHash } from 'node:crypto';

import { createCodemodeRegistry } from '@agimon-ai/po-codemode';
import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext, PoHeadlessSession } from '@agimon-ai/po-core/headless';
import { PO_WAKE_RECORDS_CONTRACT, type WakeProvider } from '@agimon-ai/po-wake/wakeRecords';
import { describe, expect, it, vi } from 'vitest';

import { createObjectiveEvaluation } from '../../../src/services/objectiveEvaluation';
import type { ObjectiveGaps } from '../../../src/services/objectiveEvaluation/type';
import {
  createObjectiveReceiptIndex,
  createObjectives,
  OBJECTIVE_JOURNAL_TYPE,
  objectiveProfileDigest,
} from '../../../src/services/objectives';
import {
  followObjectives,
  objectiveNamespace,
  objectiveRegistry,
  objectiveTool,
} from '../../../src/services/objectives/surface';
import {
  OBJECTIVE_PROFILE,
  OBJECTIVE_REGISTRY,
  type AppliedSelection,
  type ObjectiveService,
  type ObjectiveSessionParts,
  type ProfileObjective,
} from '../../../src/services/objectives/type';

const daily: ProfileObjective = {
  id: 'inbox',
  measure: 'classify',
  target: 2,
  unit: 'sweeps',
  doneCondition: 'all classified',
  requiredEvidence: 'report',
  window: { timeZone: 'Australia/Sydney', period: 'daily' },
};

const sessionId = 'assistant';
const workspaceId = 'w';
const objectOwner = { workspaceId, sessionId };

function setup(def: ProfileObjective = daily) {
  const journal: Record<string, unknown>[] = [];
  let entriesScanCount = 0;
  const state = {
    live: true,
    now: Date.parse('2026-10-04T04:00:00Z'),
    selection: {
      profileName: 'sales',
      settings: { objectives: [def] },
      signal: new AbortController().signal,
    } as AppliedSelection | undefined,
  };
  const session = {
    conversationId: 'turn',
    async *entriesNewestFirst() {
      entriesScanCount += 1;
      yield* journal;
    },
    appendCustomEntryOnce: vi.fn(async (customType: string, data: unknown, id: string, conversationId?: string) => {
      expect(conversationId).toBe('turn');
      journal.unshift({ customType, data });
      return id;
    }),
  };
  const options = {
    ...objectOwner,
    now: () => state.now,
    active: () => state.live,
    applied: () => state.selection,
    session: () => session as unknown as PoHeadlessSession,
    onNotificationFailure: vi.fn(),
  };
  const service = createObjectives(options);
  const reconnect = () => createObjectives(options);
  async function report() {
    const row = (await service.status()).objectives[0]!;
    return {
      objectiveId: row.id,
      definitionToken: row.definitionToken,
      window: row.windowId,
      actual: 1,
      evidenceRef: 'report:1',
      runId: 'a',
    };
  }
  return {
    state,
    session,
    journal,
    service,
    reconnect,
    report,
    onNotificationFailure: options.onNotificationFailure,
    getScanCount: () => entriesScanCount,
  };
}

function known(result: ObjectiveGaps) {
  if (result.state !== 'known') throw new Error('Gaps are unavailable.');
  return result.gaps;
}

describe('objectives service', () => {
  it('reports the original listener error without losing the receipt or skipping later listeners', async () => {
    const f = setup();
    const failure = new TypeError('notification failed');
    const next = vi.fn();
    f.service.subscribe(() => {
      throw failure;
    });
    f.service.subscribe(next);
    const report = await f.report();
    const receipt = await f.service.record(report);
    expect(f.onNotificationFailure.mock.calls[0]?.[0]).toBe(failure);
    expect(next).toHaveBeenCalledOnce();
    expect((await f.service.status({ runId: report.runId })).receipt).toEqual(receipt);
  });

  it('journals once under concurrent calls, reconciles exact retries after edits and refuses stale credit', async () => {
    const f = setup(),
      report = await f.report();
    const [receipt, retry] = await Promise.all([f.service.record(report), f.service.record(report)]);
    expect(receipt).toEqual(retry);
    expect(f.journal).toHaveLength(1);
    f.state.selection = {
      ...f.state.selection!,
      signal: new AbortController().signal,
      settings: { objectives: [{ ...daily, target: 3 }] },
    };
    const service = f.reconnect();
    expect(await service.record(report)).toEqual(receipt);
    expect((await service.status({ runId: 'a' })).receipt).toEqual(receipt);
    await expect(service.record({ ...report, actual: 8 })).rejects.toThrow('Conflicting');
    expect(await service.record({ ...report, runId: 'new' })).toMatchObject({
      stale: true,
      current: { objectives: [{ actual: 0, target: 3 }] },
    });
    expect(f.journal).toHaveLength(1);
    f.state.selection = { ...f.state.selection!, profileName: 'another' };
    expect((await service.status({ runId: 'a' })).receipt).toBeUndefined();
    expect(await service.record(report)).toMatchObject({ stale: true });
  });

  it('sums only distinct evidence and permits one replacement per live receipt', async () => {
    const f = setup(),
      report = await f.report();
    await expect(f.service.record({ ...report, evidenceRef: ' ' })).rejects.toThrow();
    const receipt = await f.service.record(report);
    if (!('receiptId' in receipt)) throw new Error('no receipt');
    await expect(f.service.record({ ...report, runId: 'b' })).rejects.toThrow('already');
    await f.service.record({ ...report, runId: 'b', evidenceRef: 'report:2' });
    expect((await f.service.status()).objectives[0]).toMatchObject({ met: true, actual: 2 });
    const correction = { ...report, runId: 'c', corrects: receipt.receiptId, actual: 0 };
    await f.service.record(correction);
    await expect(f.service.record({ ...correction, runId: 'd' })).rejects.toThrow('Correction');
    expect((await f.reconnect().status()).objectives[0]).toMatchObject({ met: false, actual: 1 });
    expect(f.journal).toHaveLength(3);
  });

  it('captures local DST, Monday, and month transitions and keeps late reports out of current credit', async () => {
    const f = setup(),
      report = await f.report();
    const day = (await f.service.status()).objectives[0]!;
    expect(day.end - day.start).toBe(23 * 3600000);
    f.state.now = day.end;
    expect(await f.service.record(report)).toMatchObject({ late: true });
    expect(await f.service.status({ runId: 'a' })).toMatchObject({
      receipt: { late: true },
      objectives: [{ actual: 0, start: day.end }],
    });
    for (const period of ['weekly', 'monthly'] as const) {
      const other = setup({ ...daily, window: { period, timeZone: 'Australia/Sydney' } });
      expect((await other.service.status()).objectives[0]!.start).toBe(
        Date.parse(period === 'weekly' ? '2026-09-28T00:00:00+10:00' : '2026-10-01T00:00:00+10:00'),
      );
    }
    const deadline = setup({ ...daily, window: undefined, deadline: '2026-08-01T18:00:00+10:00' });
    expect((await deadline.service.status()).objectives[0]!.gap).toContain('missed');
    await deadline.service.record({ ...(await deadline.report()), actual: 2 });
    expect((await deadline.service.status()).objectives[0]).toMatchObject({
      met: false,
      actual: 0,
      gap: expect.stringContaining('late'),
    });
  });

  it('fails closed when navigation, selection or assistant changes while queued, or storage fails', async () => {
    const f = setup(),
      report = await f.report();
    const first = f.service.record(report);
    f.session.conversationId = 'other';
    await expect(first).rejects.toThrow('changed');
    f.session.conversationId = 'turn';
    const next = f.service.record(report);
    f.state.live = false;
    await expect(next).rejects.toThrow('changed');
    f.state.live = true;
    f.session.appendCustomEntryOnce.mockRejectedValueOnce(new Error('unavailable'));
    await expect(f.service.record(report)).rejects.toThrow('unavailable');
    expect(f.journal).toHaveLength(0);
    const last = f.service.record(report);
    f.state.selection = undefined;
    await expect(last).rejects.toThrow('changed');
    await expect(f.service.status()).rejects.toThrow('unavailable');
    f.state.selection = { signal: new AbortController().signal };
    expect((await f.service.status()).objectives).toEqual([]);
  });

  it('refuses borrowed tools and child, disposed and foreign runs, while allowing fork-readonly steering status', async () => {
    const f = setup(),
      report = await f.report();
    const tool = objectiveTool(sessionId, f.service),
      ns = objectiveNamespace(sessionId, f.service);
    expect(tool.mainAgentOnly).toBe(true);
    expect(ns.access?.members?.status).toEqual({ effect: 'read', forkReadonly: 'steering' });

    const run = { sessionId, caller: 'child' as const, signal: new AbortController().signal, onDispose: vi.fn() };
    const invoke = (caller?: string, id = sessionId) =>
      tool.execute('call', { action: 'record', ...report }, undefined, undefined, {
        caller,
        sessionId: id,
      } as PoHeadlessExecutionContext);
    for (const caller of ['child', undefined]) await expect(invoke(caller)).rejects.toThrow('main agent');
    await expect(invoke('main', 'other')).rejects.toThrow('main agent');

    assertCodemodeContract({
      namespace: ns,
      run,
      examples: `const progress = (await objectives.status()).objectives[0];
if (progress.deadline === undefined) progress.window.period;
const result = await objectives.record({objectiveId:progress.id, definitionToken:progress.definitionToken, window:progress.windowId, actual:1, evidenceRef:'proof', runId:'run'});
if ('stale' in result) result.current.selectionKey; else result.receiptId;
// @ts-expect-error reports need evidence and a definition token
objectives.record({actual:1});`,
    });

    const child = ns.bind(run) as unknown as ObjectiveService;
    await expect(child.record(report)).rejects.toThrow('main agent');
    await expect(child.status()).rejects.toThrow('main agent');
    expect(() => ns.bind({ ...run, sessionId: 'foreign' })).toThrow('Foreign');

    // fork-readonly steering access: exposes detached read-only status only (no record), fences disposal
    let disposeFork: (() => void) | undefined;
    const forkBound = ns.bind({
      sessionId,
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose(fn) {
        disposeFork = () => {
          void fn();
        };
      },
    } as Parameters<typeof ns.bind>[0]) as Record<string, unknown>;
    expect(Object.keys(forkBound)).toEqual(['status']);
    expect(forkBound.record).toBeUndefined();
    const forkStatus = (await (forkBound.status as () => Promise<{ objectives: Array<{ actual: number }> }>)())!;
    expect(forkStatus).not.toHaveProperty('orgChart');
    forkStatus.objectives[0]!.actual = 999;
    expect((await f.service.status()).objectives[0]!.actual).toBe(0);
    disposeFork?.();
    await expect((forkBound.status as () => Promise<unknown>)()).rejects.toThrow('disposed');

    const main = ns.bind({ ...run, caller: 'main' }) as unknown as ObjectiveService;
    expect(Object.keys(main)).toEqual([
      'status',
      'record',
      'book',
      'claim',
      'confirm',
      'waiting',
      'team',
      'report',
      'review',
      'finishReview',
      'lessons',
      'requestImprovement',
      'outcome',
      'views',
      'publishView',
      'removeView',
      'corrections',
      'answerCorrection',
      'decision',
      'propose',
      'decide',
      'withdraw',
    ]);
    for (const name of Object.keys(main)) expect(ns.declarations).toContain(name + '(');
    run.onDispose.mock.calls.at(-1)![0]();
    await expect(main.record(report)).rejects.toThrow();
    expect(f.journal).toHaveLength(0);
    await invoke('main');
    expect(f.journal).toHaveLength(1);
  });

  it('registers and withdraws namespaces, guide, tools and callback by live marker', async () => {
    const f = setup();
    // po-assistant-terminology: ignore - persisted hub session scope key
    let bot: {} | undefined;
    const registry = objectiveRegistry(() => [
      { ...objectOwner, cwd: '/', bot },
      { ...objectOwner, workspaceId: 'other', cwd: '/', bot: {} },
    ]);
    const codemode = createCodemodeRegistry();
    const wakes: WakeProvider[] = [];
    const values: Record<string, unknown> = {
      [OBJECTIVE_REGISTRY.key]: registry,
      [OBJECTIVE_PROFILE.key]: { readApplied: () => f.state.selection },
      [PO_CODEMODE_CONTRACT.key]: codemode,
      [PO_WAKE_RECORDS_CONTRACT.key]: {
        register(provider: WakeProvider) {
          wakes.push(provider);
          return () => void wakes.splice(wakes.indexOf(provider), 1);
        },
      },
    };
    const resolve = ({ key }: { key: string }) => values[key];
    const dispose = vi.fn(),
      register = vi.fn(() => ({ dispose })),
      stopSteering = vi.fn();
    const parts = {
      host: { context: objectOwner },
      agent: {
        context: { sessionId, session: f.session },
        registerTool: register,
        registerToolRestriction: register,
        registerResource: register,
      },
      scope: {
        resolve,
        // As on a real scope: nothing runs until the contract has a provider.
        follow(key: { key: string }, fn: (value: unknown) => (() => void) | void) {
          const value = resolve(key);
          return (value === undefined ? undefined : fn(value)) ?? (() => undefined);
        },
      },
      signal: new AbortController().signal,
    } as unknown as ObjectiveSessionParts;
    const stop = followObjectives(parts, () => stopSteering);
    expect(register).not.toHaveBeenCalled();
    bot = {};
    registry.changed(sessionId);
    registry.changed(sessionId);
    expect(register).toHaveBeenCalledTimes(3);
    const entry = codemode.list().find((e) => e.name === 'objectives')!;
    expect(entry.guide).toBe('codemode-how-to-objectives');
    expect(wakes).toHaveLength(2);
    // Without a position there is no review and no correction to offer.
    for (const wake of wakes) expect(await wake.records(Date.now(), 0)).toEqual([]);
    const bound = entry.bind({
      caller: 'main',
      sessionId,
      signal: parts.signal,
      onDispose: vi.fn(),
    }) as unknown as ObjectiveService;
    expect((await bound.status()).profileName).toBe('sales');
    bot = undefined;
    await expect(bound.status()).rejects.toThrow();
    registry.changed(sessionId);
    expect(codemode.list()).toEqual([]);
    bot = {};
    registry.changed(sessionId);
    await expect(bound.status()).rejects.toThrow();
    registry.changed(sessionId, true);
    expect(codemode.list()).toEqual([]);
    registry.changed(sessionId);
    stop();
    expect(codemode.list()).toEqual([]);
    expect(wakes).toEqual([]);
    expect(dispose).toHaveBeenCalledTimes(9);
    expect(stopSteering).toHaveBeenCalledTimes(3);
  });

  it('preserves persisted journal type, profile digest, and idempotency key with a fixture receipt', async () => {
    expect(OBJECTIVE_JOURNAL_TYPE).toBe('po-network/objective-v1');
    const expectedProfileDigest = createHash('sha256')
      .update(JSON.stringify(['po-network/objective-v1', workspaceId, sessionId, 'sales']))
      .digest('base64url');
    expect(objectiveProfileDigest(workspaceId, sessionId, 'sales')).toBe(expectedProfileDigest);

    const f = setup();
    const initial = await f.service.status();
    const row = initial.objectives[0]!;
    const fixtureReceiptId = createHash('sha256')
      .update(JSON.stringify([expectedProfileDigest, row.id, row.definitionToken, row.windowId, 'fixture-run-1']))
      .digest('base64url');

    // Hydrate from a pre-existing persisted po-network/objective-v1 fixture entry.
    const fixtureJournal = [
      {
        type: 'custom',
        customType: 'po-network/objective-v1',
        data: {
          profile: expectedProfileDigest,
          receipt: {
            objectiveId: row.id,
            definitionToken: row.definitionToken,
            window: row.windowId,
            actual: 1,
            evidenceRef: 'fixture:evidence-1',
            runId: 'fixture-run-1',
            receiptId: fixtureReceiptId,
            recordedAt: f.state.now - 1000,
            late: false,
          },
        },
      },
    ];
    const fixtureSession = {
      conversationId: 'turn',
      async *entriesNewestFirst() {
        yield* fixtureJournal;
      },
      appendCustomEntryOnce: vi.fn(
        async (_customType: string, _data: unknown, idempotencyKey: string) => idempotencyKey,
      ),
    };
    const service = createObjectives({
      ...objectOwner,
      now: () => f.state.now,
      active: () => true,
      applied: () => f.state.selection,
      session: () => fixtureSession as unknown as PoHeadlessSession,
      onNotificationFailure: vi.fn(),
    });

    const loaded = await service.status({ runId: 'fixture-run-1' });
    expect(loaded.receipt?.receiptId).toBe(fixtureReceiptId);
    expect(loaded.objectives[0]?.actual).toBe(1);

    const recorded = await service.record({
      objectiveId: row.id,
      definitionToken: row.definitionToken,
      window: row.windowId,
      actual: 1,
      evidenceRef: 'fixture:evidence-2',
      runId: 'fixture-run-2',
    });
    if (!('receiptId' in recorded)) throw new Error('expected receipt');
    expect(fixtureSession.appendCustomEntryOnce).toHaveBeenCalledWith(
      'po-network/objective-v1',
      { profile: expectedProfileDigest, receipt: recorded },
      'objective:' + recorded.receiptId,
      'turn',
    );
  });

  it('caches frozen status, hydrates the journal once, and invalidates only on commit, selection, conversation, or rollover', async () => {
    const f = setup();
    const first = await f.service.status();
    const second = await f.service.status();
    expect(second).toBe(first);
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.objectives)).toBe(true);
    expect(f.getScanCount()).toBe(1);

    // 1. record() commit invalidates status cache and updates receipt index incrementally without rescanning
    const report = await f.report();
    await f.service.record(report);
    const afterRecord = await f.service.status();
    expect(afterRecord).not.toBe(first);
    expect(afterRecord.objectives[0]?.actual).toBe(1);
    expect(f.getScanCount()).toBe(1);

    // 2. selection abort / profile change invalidates cache and notifies subscribers
    const selectionController = new AbortController();
    f.state.selection = {
      profileName: 'sales',
      settings: { objectives: [daily] },
      signal: selectionController.signal,
    };
    const onInvalidate = vi.fn();
    f.service.subscribe(onInvalidate);
    const beforeAbort = await f.service.status();
    selectionController.abort();
    expect(onInvalidate).toHaveBeenCalledOnce();
    f.state.selection = {
      profileName: 'sales',
      settings: { objectives: [daily] },
      signal: new AbortController().signal,
    };
    const afterAbort = await f.service.status();
    expect(afterAbort).not.toBe(beforeAbort);

    // 3. conversation change invalidates cache and rehydrates for the new conversation
    f.session.conversationId = 'turn-2';
    const afterConv = await f.service.status();
    expect(afterConv).not.toBe(afterAbort);
    expect(f.getScanCount()).toBe(2);

    // 4. window rollover (now >= earliest window end) invalidates cache
    const beforeRollover = await f.service.status();
    expect(await f.service.status()).toBe(beforeRollover);
    f.state.now = beforeRollover.objectives[0]!.end;
    const afterRollover = await f.service.status();
    expect(afterRollover).not.toBe(beforeRollover);
    expect(afterRollover.objectives[0]!.start).toBe(beforeRollover.objectives[0]!.end);
  });

  it('exposes po/objective-evaluation with cached status, stable gap keys, and invalidation subscriptions', async () => {
    const f = setup();
    const evaluation = createObjectiveEvaluation();
    expect(await evaluation.status()).toBeUndefined();
    expect(await evaluation.gaps()).toEqual({ state: 'unavailable', reason: 'inactive' });

    const onChange = vi.fn();
    const unsub = evaluation.subscribe(onChange);
    evaluation.setService(f.service);
    expect(onChange).toHaveBeenCalledTimes(1);

    const status = await evaluation.status();
    expect(status).toBeDefined();
    expect(Object.isFrozen(status)).toBe(true);

    const first = await evaluation.gaps();
    expect(await evaluation.gaps()).toBe(first);
    const gaps1 = known(first);
    expect(gaps1).toHaveLength(1);
    expect(gaps1[0]).toMatchObject({
      objectiveId: 'inbox',
      actual: 0,
      target: 2,
      gap: '2 sweeps require evidence',
      line: 'inbox · 0/2 · 2 sweeps require evidence',
    });
    expect(gaps1[0]!.key).toMatch(/^[0-9a-f]{64}$/u);
    expect(gaps1[0]!.text).toContain(gaps1[0]!.key.slice(0, 16));

    // Recording progress changes the gap key and fires subscribe
    await f.service.record(await f.report());
    expect(onChange).toHaveBeenCalledTimes(2);
    const gapsAfter = known(await evaluation.gaps());
    expect(gapsAfter[0]!.actual).toBe(1);
    expect(gapsAfter[0]!.key).not.toBe(gaps1[0]!.key);

    // Completing the objective clears gaps
    await f.service.record({ ...(await f.report()), runId: 'b', evidenceRef: 'report:2' });
    expect(await evaluation.gaps()).toEqual({ state: 'known', gaps: [] });

    // Missing profile / objectives produce a missing gap
    f.state.selection = { signal: new AbortController().signal };
    const missingProfileGaps = known(await evaluation.gaps());
    expect(missingProfileGaps).toHaveLength(1);
    expect(missingProfileGaps[0]).toMatchObject({
      missing: 'profile',
      line: 'Missing assistant profile',
    });

    unsub();
    evaluation.dispose();
    expect(await evaluation.status()).toBeUndefined();
  });

  it('adds unmet objectives of the position in the book to the gaps, once each', async () => {
    const f = setup();
    const row = (objectiveId: string, over: object = {}, approvedBy = 'owner') => ({
      objective: {
        key: { ownerType: 'position', ownerId: 'north', objectiveId },
        measure: 'Calls',
        unit: 'calls',
        target: 10,
        revision: 2,
        retired: false,
        approvedBy,
      },
      period: { start: 1, end: 2 },
      state: 'known',
      met: false,
      ...over,
    });
    let own: unknown = {
      available: true,
      objectives: [
        row('calls', { value: 4 }),
        row('new', { state: 'unknown' }),
        row('done', { value: 10, met: true }),
        row('inbox', { value: 0 }, 'profile'),
      ],
    };
    let changed = () => {};
    const stop = vi.fn();
    const evaluation = createObjectiveEvaluation();
    evaluation.setService(f.service, {
      own: async () => own as never,
      onChanged: (listener) => {
        changed = listener;
        return stop;
      },
    });
    const first = await evaluation.gaps();
    expect(known(first).map(({ objectiveId }) => objectiveId)).toEqual([
      'inbox',
      'book:position/north/calls',
      'book:position/north/new',
    ]);
    expect(known(first)[1]).toMatchObject({ actual: 4, target: 10, line: 'Calls · 4/10 · 6 calls to go' });
    // Nothing proven is unknown, never zero.
    expect(known(first)[2]).not.toHaveProperty('actual');
    expect(known(first)[2]!.line).toBe('Calls · ?/10 · no proven result yet');
    expect(await evaluation.gaps()).toBe(first);

    const onChange = vi.fn();
    evaluation.subscribe(onChange);
    changed();
    expect(onChange).toHaveBeenCalledOnce();
    // Objectives in the book count, so an empty profile is not a missing setup.
    f.state.selection = {
      profileName: 'sales',
      settings: { objectives: [] },
      signal: new AbortController().signal,
    };
    expect(known(await evaluation.gaps()).map(({ missing }) => missing)).toEqual([undefined, undefined]);
    own = { available: false, reason: 'storage' };
    expect(await evaluation.gaps()).toEqual({ state: 'unavailable', reason: 'unreadable' });
    own = undefined;
    expect(known(await evaluation.gaps())).toMatchObject([{ missing: 'objectives' }]);
    evaluation.dispose();
    expect(stop).toHaveBeenCalledOnce();
  });

  it('reports gaps as unavailable when objectives cannot be read, never as none', async () => {
    const f = setup();
    const evaluation = createObjectiveEvaluation(f.service);
    vi.spyOn(f.service, 'status').mockRejectedValueOnce(new Error('disk is gone'));
    expect(await evaluation.gaps()).toEqual({ state: 'unavailable', reason: 'unreadable' });
    expect(await evaluation.gaps()).toMatchObject({ state: 'known' });
    evaluation.dispose();
  });

  it('deduplicates concurrent receipt index hydration calls', async () => {
    const index = createObjectiveReceiptIndex();
    let scans = 0;
    const session = {
      conversationId: 'conv-1',
      async *entriesNewestFirst() {
        scans += 1;
        await Promise.resolve();
        yield {
          type: 'custom',
          customType: OBJECTIVE_JOURNAL_TYPE,
          data: {
            profile: 'p1',
            receipt: {
              objectiveId: 'inbox',
              definitionToken: 'tok',
              window: '0:100',
              actual: 1,
              evidenceRef: 'ev',
              runId: 'r1',
              receiptId: 'rec1',
              recordedAt: 50,
              late: false,
            },
          },
        };
      },
    } as unknown as PoHeadlessSession;

    const [a, b] = await Promise.all([index.read(session, 'conv-1', 'p1'), index.read(session, 'conv-1', 'p1')]);
    expect(scans).toBe(1);
    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
  });
});
