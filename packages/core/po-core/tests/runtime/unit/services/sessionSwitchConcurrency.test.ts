import { Effect, Scope } from 'effect';
import { TestClock } from 'effect/testing';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionSwitchRequest, SessionSwitchValues } from '../../../../src/schemas/sessionSwitch';
import { createSessionSwitch, type SwitchPorts, type SwitchReceipt } from '../../../../src/services/sessionSwitch';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const flush = async () => {
  for (let index = 0; index < 20; index++) await new Promise((resolve) => setTimeout(resolve, 0));
};

const scopes: Scope.Closeable[] = [];
afterEach(async () => {
  for (const scope of scopes.splice(0))
    await Effect.runPromise(Scope.close(scope, { _tag: 'Success', value: undefined } as never));
});

function fixture(options: { declarative?: boolean; ports?: Partial<SwitchPorts> } = {}) {
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const clock = Effect.runSync(Scope.provide(scope)(TestClock.make()));
  let committed: SessionSwitchValues = { mode: [], domains: [], model: ['a/old'], fast: ['false'], preset: ['dev'] };
  const journal: SwitchReceipt[] = [];
  const releases: Array<[string, boolean]> = [];
  const compact = vi.fn(async (_id: string, _text: string, _signal: AbortSignal): Promise<string | undefined> => 'cp');
  const applyTarget = vi.fn(async (_from: SessionSwitchValues, to: SessionSwitchValues) => {
    committed = { ...committed, ...to };
  });
  const errors: unknown[] = [];
  const coordinator = createSessionSwitch({
    session: 'demo',
    clock,
    source: async () => ({ branch: 'main', revision: 1, settings: 'stable' }),
    reserve: (id) => ({ waitForIdle: async () => {}, release: (applied) => releases.push([id, applied]) }),
    compact,
    checkpointCurrent: async () => true,
    save: async (receipt) => {
      journal.push(structuredClone(receipt));
    },
    applying: async (_id, apply) => apply(),
    applicationId: () => undefined,
    report: (error) => errors.push(error),
    ...(options.declarative
      ? {
          readCommitted: async () => structuredClone(committed),
          validateTarget: async () => {},
          applyTarget,
        }
      : {}),
    ...options.ports,
  });
  const request = (from: SessionSwitchValues, to: SessionSwitchValues, extra: Partial<SessionSwitchRequest> = {}) =>
    coordinator.service.request({
      from,
      to,
      authority: 'human',
      validate: async () => {},
      apply: async () => {},
      ...extra,
    });
  const advance = async (ms: number) => {
    await flush();
    await Effect.runPromise(clock.adjust(ms));
    await flush();
  };
  return {
    ...coordinator,
    request,
    advance,
    compact,
    applyTarget,
    journal,
    releases,
    errors,
    committed: () => committed,
  };
}

describe('session switch concurrency', () => {
  it('routes declared actions and disabled inverses without invoking unavailable owners', async () => {
    const { service, close } = fixture({ declarative: true });
    const facts = { id: 'custom', active: true, enabled: false, available: true, supported: true };
    expect(service.routeMode?.(facts)).toBe('invoke');
    expect(service.routeMode?.({ ...facts, supported: false })).toBe('unavailable');
    expect(service.routeMode?.({ ...facts, available: false })).toBe('unavailable');
    expect(service.routeMode?.({ ...facts, available: false, active: false })).toBe('inverse');
    await close();
  });
  it('coalesces a rapid burst across all 7 axes into one switch without busy errors', async () => {
    const f = fixture({ declarative: true });
    const changes: Array<[SessionSwitchValues, SessionSwitchValues]> = [
      [{ mode: [] }, { mode: ['plan'] }],
      [{ preset: ['dev'] }, { preset: ['work'] }],
      [{ profile: [] }, { profile: ['p1'] }],
      [{ domains: [] }, { domains: ['code'] }],
      [{ model: ['a/old'] }, { model: ['a/new'] }],
      [{ thinking: ['low'] }, { thinking: ['high'] }],
      [{ fast: ['false'] }, { fast: ['true'] }],
    ];
    const ids = new Set<string>();
    for (const [from, to] of changes) {
      ids.add((await f.request(from, to)).id);
      await f.advance(100);
    }
    expect(ids.size).toBe(1);
    expect(f.compact).not.toHaveBeenCalled();
    await f.advance(150);
    await vi.waitFor(() => expect(f.service.current()?.phase).toBe('complete'));
    expect(f.compact).toHaveBeenCalledOnce();
    expect(Object.keys(f.applyTarget.mock.calls[0]![1]).sort()).toEqual(
      ['domains', 'fast', 'mode', 'model', 'preset', 'profile', 'thinking'].sort(),
    );
    await f.close();
  });

  it('caps collection at SwitchCollectCapMs even while requests keep arriving', async () => {
    const f = fixture({ declarative: true });
    await f.request({ mode: [] }, { mode: ['plan'] });
    for (let index = 0; index < 20 && !f.compact.mock.calls.length; index++) {
      await f.request({ domains: [] }, { domains: index % 2 ? [] : ['code' + index] });
      await f.advance(100);
    }
    expect(f.compact).toHaveBeenCalledOnce();
    expect(f.journal.length).toBeLessThan(20);
    await f.close();
  });

  it('collapses Plan off -> on -> off to unchanged and opens the gate', async () => {
    const f = fixture({ declarative: true });
    const first = await f.request({ mode: [] }, { mode: ['plan'] });
    const second = await f.request({ mode: ['plan'] }, { mode: [] });
    expect(second.status).toBe('unchanged');
    await f.advance(0);
    expect(await first.settled).toMatchObject({ phase: 'complete', to: {} });
    expect(f.compact).not.toHaveBeenCalled();
    expect(f.applyTarget).not.toHaveBeenCalled();
    expect(f.releases).toEqual([[first.id, true]]);
    expect(f.service.hasActive?.()).toBe(false);
    await f.close();
  });

  it('keeps Plan ON for Plan on -> off -> on', async () => {
    const f = fixture({ declarative: true });
    const first = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.request({ mode: ['plan'] }, { mode: [] });
    // A collapse resolves the active switch; a later request starts fresh.
    const third = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    expect(await third.settled).toMatchObject({ phase: 'complete', to: { mode: ['plan'] } });
    expect((await first.settled).phase).toBe('complete');
    expect(f.committed().mode).toEqual(['plan']);
    await f.close();
  });

  it('merges a user full-set selection with independent plugin toggles', async () => {
    const f = fixture({ declarative: true });
    const user = await f.request({ mode: [] }, {}, { ops: { mode: { kind: 'set', values: ['plan'] } } });
    await f.request({}, {}, { authority: 'plugin', ops: { mode: { kind: 'patch', add: ['help'] } } });
    await f.request({}, {}, { authority: 'plugin', ops: { domains: { kind: 'patch', add: ['code'] } } });
    await f.advance(150);
    expect(await user.settled).toMatchObject({
      phase: 'complete',
      to: { mode: ['plan', 'help'], domains: ['code'] },
    });
    await f.close();
  });

  it('coalesces Model + Fast into one checkpoint', async () => {
    const f = fixture({ declarative: true });
    const model = await f.request({ model: ['a/old'] }, { model: ['openai-codex/gpt'] });
    const fast = await f.request({ fast: ['false'] }, { fast: ['true'] });
    expect(fast.id).toBe(model.id);
    await f.advance(150);
    expect(await model.settled).toMatchObject({ to: { model: ['openai-codex/gpt'], fast: ['true'] } });
    expect(f.compact).toHaveBeenCalledOnce();
    await f.close();
  });

  it('supersedes compaction on capability changes and reuses it for sampler-only changes', async () => {
    const f = fixture({ declarative: true });
    const firstAttempt = deferred<string | undefined>();
    let aborted = false;
    f.compact.mockImplementationOnce(async (_id, _text, signal) => {
      signal.addEventListener('abort', () => {
        aborted = true;
        firstAttempt.resolve(undefined);
      });
      return firstAttempt.promise;
    });
    const admission = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    expect(f.service.current()?.phase).toBe('compacting');
    await f.request({ fast: ['false'] }, { fast: ['true'] });
    await flush();
    expect(aborted).toBe(false);
    await f.request({ domains: [] }, { domains: ['code'] });
    await flush();
    expect(aborted).toBe(true);
    await f.advance(150);
    expect(await admission.settled).toMatchObject({
      phase: 'complete',
      to: { mode: ['plan'], domains: ['code'], fast: ['true'] },
    });
    expect(f.compact).toHaveBeenCalledTimes(2);
    expect(f.compact.mock.calls[1]![1]).toContain('"domains":["code"]');
    await f.close();
  });

  it('collapses during compaction after the attempt settles', async () => {
    const f = fixture({ declarative: true });
    const attempt = deferred<string | undefined>();
    let settled = false;
    f.compact.mockImplementationOnce(async (_id, _text, signal) => {
      signal.addEventListener('abort', () =>
        setTimeout(() => {
          settled = true;
          attempt.resolve(undefined);
        }, 5),
      );
      return attempt.promise;
    });
    const admission = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    expect((await f.request({ mode: ['plan'] }, { mode: [] })).status).toBe('unchanged');
    expect(await admission.settled).toMatchObject({ phase: 'complete', to: {} });
    expect(settled).toBe(true);
    expect(f.applyTarget).not.toHaveBeenCalled();
    expect(f.releases.at(-1)).toEqual([admission.id, true]);
    await f.close();
  });

  it('stages latest-wins queuedNext during applying and launches it against fresh committed settings', async () => {
    const f = fixture({ declarative: true });
    const gate = deferred<void>();
    const original = f.applyTarget.getMockImplementation()!;
    f.applyTarget.mockImplementationOnce(async (from, to) => {
      await gate.promise;
      await original(from, to);
    });
    const first = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    await vi.waitFor(() => expect(f.service.current()?.phase).toBe('applying'));
    const a = await f.request({ model: ['a/old'] }, { model: ['a/mid'] });
    const b = await f.request({ model: ['a/old'] }, { model: ['a/new'] });
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(first.id);
    gate.resolve();
    expect((await first.settled).phase).toBe('complete');
    await f.advance(150);
    expect(await b.settled).toMatchObject({ phase: 'complete', from: { model: ['a/old'] }, to: { model: ['a/new'] } });
    expect(f.committed()).toMatchObject({ mode: ['plan'], model: ['a/new'] });
    await f.close();
  });

  it('bumps seq on every save and restore keeps the highest seq', async () => {
    const f = fixture({ declarative: true });
    const admission = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.request({ domains: [] }, { domains: ['code'] });
    await f.advance(150);
    await admission.settled;
    const seqs = f.journal.map((item) => item.seq!);
    expect(seqs).toEqual([...seqs].sort((left, right) => left - right));
    expect(new Set(seqs).size).toBe(seqs.length);
    const restarted = fixture();
    const failed = { ...f.journal.at(-1)!, phase: 'failed' as const, seq: 99, id: 'newest' };
    restarted.restore(failed);
    restarted.restore({ ...f.journal[0]!, seq: 1, id: 'older' });
    expect(restarted.service.current()?.id).toBe('newest');
    await restarted.close();
    await f.close();
  });

  it('releases the gate on non-retryable failure and on dismiss', async () => {
    const f = fixture({ declarative: true });
    f.applyTarget.mockRejectedValueOnce(new Error('lost'));
    const first = await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    expect(await first.settled).toMatchObject({ phase: 'failed', retryable: false });
    expect(f.releases.at(-1)).toEqual([first.id, true]);

    f.compact.mockRejectedValueOnce(new Error('offline'));
    const second = await f.request({ mode: [] }, { mode: ['help'] });
    await f.advance(150);
    expect(await second.settled).toMatchObject({ phase: 'failed', retryable: true });
    expect(f.releases.at(-1)).toEqual([second.id, false]);
    await f.service.dismiss?.(second.id);
    expect(f.releases.at(-1)).toEqual([second.id, true]);
    expect(f.service.current()).toMatchObject({ phase: 'failed', retryable: false });
    await expect(f.service.retry(second.id)).rejects.toThrow(/Stale/);
    await f.close();
  });

  it('never throws busy for any axis in any phase', async () => {
    const f = fixture({ declarative: true });
    const gate = deferred<string | undefined>();
    f.compact.mockReturnValueOnce(gate.promise);
    await f.request({ mode: [] }, { mode: ['plan'] });
    await f.advance(150);
    const axes = ['preset', 'profile', 'domains', 'model', 'thinking', 'fast'] as const;
    for (const axis of axes) await expect(f.request({ [axis]: ['x'] }, { [axis]: ['y'] })).resolves.toBeDefined();
    gate.resolve('cp');
    await flush();
    expect(f.errors.filter((error) => /busy/.test(String(error)))).toEqual([]);
    await f.close();
  });
});

it('executes the repeated winner B after B, C, B and skips cancelled mode effects', async () => {
  const f = fixture();
  const calls: string[] = [];
  for (const model of ['B', 'C', 'B'])
    await f.request(
      { model: ['A'] },
      { model: [model] },
      {
        apply: async () => {
          calls.push(model);
        },
      },
    );
  await f.request(
    { mode: [] },
    { mode: ['plan'] },
    {
      apply: async () => {
        calls.push('on');
      },
    },
  );
  const last = await f.request(
    { mode: ['plan'] },
    { mode: [] },
    {
      apply: async () => {
        calls.push('off');
      },
    },
  );
  await f.advance(150);
  await last.settled;
  await f.close();
  expect(calls).toEqual(['B']);
});

it('saves queued winners before ack and hands off without opening on an unrelated successor', async () => {
  const blocked = deferred<void>();
  const events: string[] = [];
  function reserve(id: string): ReturnType<SwitchPorts['reserve']> {
    return {
      waitForIdle: async () => {},
      handoff(next) {
        events.push(id + '>' + next);
        return reserve(next);
      },
      release(open) {
        events.push(id + ':' + open);
      },
    };
  }
  const f = fixture({ declarative: true, ports: { interactive: true, reserve } });
  f.applyTarget.mockImplementationOnce(async () => {
    await blocked.promise;
    throw new Error('partial');
  });
  const first = await f.request({ model: ['a/old'] }, { model: ['new'] }, { requestId: 'first' });
  await f.advance(150);
  const queued = await f.request({ preset: ['dev'] }, { preset: ['work'] }, { requestId: 'next' });
  expect(queued.disposition).toBe('queued');
  expect(f.journal.at(-1)).toMatchObject({
    queued: { id: queued.id, to: { preset: ['work'] } },
    winners: { preset: { requestId: 'next', revision: 1 } },
  });
  const interrupted = fixture({ ports: { interactive: true } });
  interrupted.restore(f.journal.at(-1)!);
  expect(interrupted.service.current()).toMatchObject({ restored: true, held: true, phase: 'failed' });
  expect(interrupted.service.outcome?.('next')).toMatchObject({ status: 'queued' });
  await interrupted.close();
  blocked.resolve();
  await first.settled;
  await f.advance(150);
  expect(await queued.settled).toMatchObject({
    phase: 'failed',
    held: true,
    failedAxes: ['model'],
    actual: { preset: ['work'], model: ['a/old'] },
  });
  expect(events).toEqual([first.id + '>' + queued.id, queued.id + ':false']);
  const restarted = fixture({ ports: { interactive: true } });
  restarted.restore(f.journal.at(-1)!);
  expect(restarted.service.current()).toMatchObject({ held: true, failedAxes: ['model'], retryable: false });
  await restarted.service.dismiss?.(queued.id, 'dismiss');
  await restarted.service.dismiss?.(queued.id);
  expect(restarted.releases).toEqual([
    [queued.id, false],
    [queued.id, true],
  ]);
  const dismissed = fixture();
  dismissed.restore(restarted.journal.at(-1)!);
  expect(dismissed.service.current()).toMatchObject({ resolution: 'dismissed', held: false });
  expect(dismissed.releases).toEqual([]);
  await dismissed.close();
  await restarted.close();
  await f.close();
});

it('settles both batches on shutdown even when an external idle wait ignores abort', async () => {
  const idle = deferred<void>();
  const release = vi.fn();
  const f = fixture({ ports: { reserve: () => ({ waitForIdle: () => idle.promise, release }) } });
  const first = await f.request({ mode: [] }, { mode: ['plan'] });
  const queued = await f.request({ mode: [] }, { mode: ['help'] }, { signal: new AbortController().signal });
  await f.close();
  for (const pick of [first, queued]) expect(await pick.settled).toMatchObject({ phase: 'failed', retryable: false });
  expect(release).toHaveBeenCalledWith(false);
  idle.resolve();
});

it('holds the gate through a failed final save and a failed dismissal', async () => {
  let reject = true;
  const f = fixture({
    ports: {
      interactive: true,
      save: async (receipt) => {
        if (reject && (receipt.phase === 'complete' || receipt.resolution)) throw new Error('disk');
      },
    },
  });
  const first = await f.request({ mode: [] }, { mode: ['help'] });
  await f.advance(150);
  expect(await first.settled).toMatchObject({ phase: 'failed', persistenceFailed: true, held: true });
  await expect(f.service.dismiss?.(first.id)).rejects.toThrow('disk');
  expect(f.releases).toEqual([[first.id, false]]);
  reject = false;
  await f.service.dismiss?.(first.id);
  expect(f.releases.at(-1)).toEqual([first.id, true]);
  await f.close();
});

it('validates surviving members beside the composite and rolls back live snapshots in reverse order', async () => {
  const changes: string[] = [];
  const composite = vi.fn(async () => {}),
    validate = vi.fn(async () => {});
  const f = fixture({
    ports: {
      validateTarget: composite,
      interactive: true,
      readCommitted: async () => ({ model: ['old'], fast: ['false'] }),
    },
  });
  const reversible = (label: string) => ({
    validate,
    snapshot: async () => changes.length,
    rollback: async (snapshot: unknown) => {
      changes.push(label + ' undo ' + String(snapshot));
    },
    apply: async () => {
      changes.push(label);
      if (label === 'fast') throw new Error('partial');
    },
  });
  const first = await f.request({ fast: ['false'] }, { fast: ['true'] }, reversible('fast'));
  await f.request({ model: ['old'] }, { model: ['new'] }, reversible('model'));
  await f.advance(150);
  expect(await first.settled).toMatchObject({ held: true, actual: { model: ['old'] } });
  expect(composite).toHaveBeenCalled();
  expect(validate).toHaveBeenCalledWith({ model: ['new'], fast: ['true'] }, expect.any(AbortSignal));
  expect(changes).toEqual(['model', 'fast', 'fast undo 1', 'model undo 0']);
  await f.close();
});

it('restores a bounded outcome journal and monotonic per-id revisions', async () => {
  const f = fixture();
  for (let index = 0; index < 65; index++)
    await f.request({ model: ['a'] }, { model: ['a'] }, { requestId: 'r' + index });
  const first = await f.request({ mode: [] }, { mode: ['plan'] }, { requestId: 'plan' });
  await f.request({ mode: [] }, { mode: ['help'] }, { requestId: 'help' });
  await f.request({ mode: ['plan'] }, { mode: [] }, { requestId: 'off' });
  await f.advance(150);
  await first.settled;
  const restarted = fixture();
  const receipt = f.journal.at(-1)!;
  expect(receipt.outcomes).toHaveLength(64);
  restarted.restore(receipt);
  expect(restarted.service.outcome?.('r0')).toBeUndefined();
  expect(restarted.service.outcome?.('r64')?.status).toBe('unchanged');
  expect(restarted.service.outcome?.('plan')?.status).toBe('superseded');
  expect(restarted.service.revisions?.()).toEqual({ model: 65, 'mode:plan': 2, 'mode:help': 1 });
  await restarted.close();
  await f.close();
});

it.each(['shouldCompact', 'verifyFit'] as const)(
  'restarts collection when a model pick interrupts %s',
  async (phase) => {
    const paused = deferred<void>();
    const signals: AbortSignal[] = [];
    const work = async (signal: AbortSignal) => {
      signals.push(signal);
      await paused.promise;
    };
    const f = fixture({
      declarative: true,
      ports: {
        shouldCompact: async (signal) => {
          if (phase === 'shouldCompact') await work(signal);
          return false;
        },
        verifyFit: phase === 'verifyFit' ? work : undefined,
      },
    });
    const first = await f.request({}, { model: ['b'] }, { requestId: 'b' });
    await f.advance(150);
    const second = await f.request({}, { model: ['c'] }, { requestId: 'c' });
    paused.resolve();
    await f.advance(100);
    expect(signals[0]?.aborted).toBe(true);
    expect(first.id).toBe(second.id);
    await f.request({}, { preset: ['other'] });
    await f.advance(149);
    expect(signals).toHaveLength(1);
    await f.advance(1);
    expect(await first.settled).toMatchObject({
      phase: 'complete',
      from: { model: ['a/old'] },
      to: { model: ['c'], preset: ['other'] },
    });
    expect(f.service.outcome?.('b')?.status).toBe('superseded');
    expect(f.applyTarget).toHaveBeenCalledOnce();
    await f.close();
  },
);

it('skips budget and fit checks for sampler preferences even after a model reversal', async () => {
  const shouldCompact = vi.fn(async () => true);
  const verifyFit = vi.fn(async () => {});
  const f = fixture({ declarative: true, ports: { shouldCompact, verifyFit } });
  const first = await f.request({}, { model: ['b'], fast: ['true'] });
  await f.request({}, { model: ['a/old'], thinking: ['low'] });
  await f.advance(150);
  expect(await first.settled).toMatchObject({ phase: 'complete', to: { fast: ['true'], thinking: ['low'] } });
  expect(shouldCompact).not.toHaveBeenCalled();
  expect(verifyFit).not.toHaveBeenCalled();
  expect(f.compact).not.toHaveBeenCalled();
  await f.close();
});

it('seals the batch synchronously at summary placement and rejects stale attempts', async () => {
  const starts: Array<() => boolean> = [];
  const gate = deferred<void>();
  const f = fixture({
    declarative: true,
    ports: {
      compact: async (_id, _text, signal, begin) => {
        starts.push(begin);
        if (starts.length === 1)
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve()));
        else await gate.promise;
        return 'cp';
      },
    },
  });
  const first = await f.request({}, { model: ['b'] });
  await f.advance(150);
  await f.request({}, { model: ['c'] });
  await f.request({}, { model: ['b'] });
  await f.advance(150);
  expect(starts[0]!()).toBe(false);
  expect(starts[1]!()).toBe(true);
  const next = await f.request({}, { model: ['a/old'] });
  expect(next.disposition).toBe('queued');
  gate.resolve();
  expect(await first.settled).toMatchObject({ phase: 'complete', to: { model: ['b'] } });
  await f.advance(150);
  expect(await next.settled).toMatchObject({ phase: 'complete', from: { model: ['b'] } });
  await f.close();
});

it('never folds a later request into a queued approval', async () => {
  const f = fixture({ declarative: true });
  const first = await f.request({}, { preset: ['work'] });
  const approval = await f.request(
    {},
    { mode: ['plan'] },
    { approvedPlan: { path: 'approved', sha256: 'hash' }, requestId: 'approved' },
  );
  const later = f.request({}, { mode: ['other'] }, { requestId: 'next' });
  await f.advance(150);
  await first.settled;
  const next = await later;
  expect(next.id).not.toEqual(approval.id);
  expect(await approval.settled).toMatchObject({ to: { mode: ['plan'] } });
  await f.advance(150);
  expect(await next.settled).toMatchObject({ from: { mode: ['plan'] }, to: { mode: ['plan', 'other'] } });
  await f.close();
});

it.each([true, false])('keeps an explicit model over a mode default, explicit first: %s', async (explicitFirst) => {
  const f = fixture();
  const writes: SessionSwitchValues[] = [];
  const apply = async (_signal?: AbortSignal, target?: SessionSwitchValues) => {
    writes.push(target!);
  };
  const explicit = () => f.request({ model: ['a'] }, { model: ['choice'] }, { apply, requestId: 'choice' });
  const mode = () =>
    f.request(
      { model: ['a'], mode: [] },
      { model: ['default'], mode: ['plan'] },
      { apply, requestId: 'plan', requiresMode: 'plan' },
    );
  const first = await (explicitFirst ? explicit() : mode());
  await (explicitFirst ? mode() : explicit());
  await f.advance(150);
  expect(await first.settled).toMatchObject({
    phase: 'complete',
    to: { model: ['choice'], mode: ['plan'] },
    winners: { model: { requestId: 'choice' } },
  });
  expect(writes).toEqual([{ mode: ['plan'] }, { model: ['choice'] }]);
  await f.close();
});
