import { describe, it, expect, vi } from 'vitest';

import type { SessionSwitchRequest, SessionSwitchValues } from '../../../../src/schemas/sessionSwitch';
import {
  createSessionSwitch,
  type SwitchPorts,
  type SwitchReceipt,
  type SessionSwitchReservation,
} from '../../../../src/services/sessionSwitch';
import { Journal } from '../../../../src/services/sessionSwitch/journal';
import { storage } from '../../../../src/services/sessionSwitch/storage';

function latch() {
  let open!: () => void;
  const awaitOpen = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, awaitOpen };
}
function switchPorts(overrides: Partial<SwitchPorts> = {}) {
  const saved: SwitchReceipt[] = [];
  const live: SessionSwitchValues = { model: ['A'] };
  const release = vi.fn();
  const handoff = vi.fn((id: string) => reserve(id));
  function reserve(id: string): SessionSwitchReservation {
    return { handoff, release: (open) => release(id, open), waitForIdle: async () => {} };
  }
  const ports: SwitchPorts = {
    session: 'test',
    interactive: true,
    quietMs: 0,
    source: async () => ({ branch: 'main', revision: 1, settings: 'stable' }),
    readCommitted: async () => structuredClone(live),
    reserve,
    compact: async () => undefined,
    checkpointCurrent: async () => false,
    save: async (receipt) => {
      saved.push(receipt);
    },
    applying: async (_id, apply) => apply(),
    applicationId: () => undefined,
    report: () => {},
    ...overrides,
  };
  return { ports, saved, release, handoff, live };
}
function fixture(overrides: Partial<SwitchPorts> = {}) {
  const { ports, saved, release, handoff, live } = switchPorts(overrides);
  const runtime = createSessionSwitch(ports);
  const pick = (requestId: string, to: SessionSwitchValues, extra: Partial<SessionSwitchRequest> = {}) =>
    runtime.service.request({
      authority: 'test',
      requestId,
      from: structuredClone(live),
      to,
      validate: async () => {},
      apply: async () => {
        Object.assign(live, to);
      },
      ...extra,
    });
  const writing = latch(),
    resume = latch();
  const block = async () => {
    const first = await pick(
      'first',
      { model: ['B'] },
      {
        apply: async () => {
          writing.open();
          await resume.awaitOpen;
          live.model = ['B'];
        },
      },
    );
    await writing.awaitOpen;
    return first;
  };
  return { ...runtime, saved, pick, block, resume, release, handoff, live };
}

describe('serialized switch ownership', () => {
  it('transfers a collapsed queued pick against the fresh commit without opening between batches', async () => {
    const f = fixture();
    const first = await f.block();
    const second = await f.pick('second', { model: ['B'] });
    expect(f.release).not.toHaveBeenCalled();
    f.resume.open();
    await first.settled;
    expect(await second.settled).toMatchObject({ phase: 'complete', to: {} });
    expect(f.handoff).toHaveBeenCalledWith(second.id);
    expect(f.release.mock.calls).toEqual([[second.id, true]]);
    expect(f.service.outcome?.('second')?.status).toBe('unchanged');
    await f.close();
  });
  it('settles a transferred batch when the next source read fails, then accepts another request', async () => {
    let fail = false;
    const f = fixture({
      source: async () => {
        if (fail) throw new Error('read');
        return { branch: 'main', revision: 1, settings: 'stable' };
      },
    });
    const first = await f.block();
    const queued = await f.pick('queued', { fast: ['true'] });
    fail = true;
    f.resume.open();
    await first.settled;
    expect(await queued.settled).toMatchObject({ phase: 'failed', held: true, failedAxes: ['fast'] });
    expect(f.release.mock.calls).toEqual([[queued.id, false]]);
    expect(f.service.revisions?.().fast).toBe(2);
    fail = false;
    const later = await f.pick('later', { fast: ['false'] });
    expect(await later.settled).toMatchObject({ phase: 'complete', held: false });
    expect(f.release).toHaveBeenLastCalledWith(later.id, true);
    await f.close();
  });
  it('preserves the removed mode id across restart and failed queue transfer', async () => {
    const f = fixture();
    f.live.mode = ['keep', 'remove'];
    const first = await f.block();
    const queued = await f.pick('remove', { mode: ['keep'] });
    const restarted = fixture();
    restarted.restore(f.saved.at(-1)!);
    expect(restarted.service.current()?.failedAxes).toEqual(['model', 'mode:remove']);
    await restarted.close();
    f.handoff.mockImplementationOnce(() => {
      throw new Error('transfer failed');
    });
    f.resume.open();
    await first.settled;
    expect(await queued.settled).toMatchObject({ failedAxes: ['mode:remove'], held: true });
    await f.close();
  });
  it('waits for an uncancellable mutation before releasing ownership on close', async () => {
    const f = fixture();
    const first = await f.block();
    const next = await f.pick('next', { model: ['C'] });
    const closing = f.close();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(f.release).not.toHaveBeenCalled();
    f.resume.open();
    await closing;
    expect(await first.settled).toMatchObject({ phase: 'failed' });
    expect(await next.settled).toMatchObject({ phase: 'failed' });
    expect(f.live.model).toEqual(['B']);
    expect(f.release.mock.calls).toEqual([[first.id, false]]);
  });
  it('rechecks source version across validation and persists rejected ids without applying', async () => {
    let revision = 0;
    const f = fixture({ source: async () => ({ branch: 'main', revision, settings: String(revision) }) });
    const validate = vi.fn(async () => {
      revision++;
    });
    await expect(f.pick('denied', { model: ['B'] }, { validate })).rejects.toThrow('Stale');
    expect(validate).toHaveBeenCalledTimes(3);
    expect(f.live.model).toEqual(['A']);
    const restarted = fixture();
    restarted.restore(f.saved.at(-1)!);
    expect(restarted.service.outcome?.('denied')).toMatchObject({ status: 'rejected' });
    await restarted.close();
    await f.close();
  });
  it('persists the hold after a transient first-save failure without a request id', async () => {
    let attempts = 0;
    let marker: SwitchReceipt | undefined;
    const f = fixture({
      save: async (receipt) => {
        if (!attempts++) throw new Error('disk');
        marker = receipt;
      },
    });
    await expect(f.pick('legacy', { model: ['B'] }, { requestId: undefined })).rejects.toThrow('disk');
    const restarted = fixture();
    restarted.restore(marker!);
    expect(restarted.service.current()).toMatchObject({ phase: 'failed', persistenceFailed: true, held: true });
    expect(restarted.release).toHaveBeenCalledWith(marker!.id, false);
    await restarted.close();
    await f.close();
  });
  it('fences a late unacknowledged save on shutdown and never begins the mutation', async () => {
    const saving = latch(),
      late = latch();
    let signal: AbortSignal | undefined;
    const f = fixture({
      save: async (_receipt, owner) => {
        signal = owner;
        saving.open();
        await late.awaitOpen;
      },
    });
    const admission = expect(f.pick('one', { model: ['B'] })).rejects.toBeDefined();
    await saving.awaitOpen;
    await f.close();
    await admission;
    expect(signal?.aborted).toBe(true);
    late.open();
    expect(f.live.model).toEqual(['A']);
    expect(f.release).toHaveBeenCalledWith(expect.any(String), false);
  });
});

describe('switch storage deadlines', () => {
  it('clears deadlines after reads, saves and failures', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const { ports } = switchPorts();
    const journal = new Journal();
    const store = storage(ports, new AbortController().signal, journal);
    const receipt: SwitchReceipt = {
      session: 'test',
      id: 'one',
      phase: 'waiting',
      authority: 'test',
      branch: 'main',
      revision: 1,
      from: {},
      to: {},
      retryable: false,
    };
    const read = store.read();
    expect(vi.getTimerCount()).toBe(1);
    await read;
    await store.source();
    await store.readBack();
    await store.save(receipt);
    expect(vi.getTimerCount()).toBe(0);
    ports.save = async () => {
      journal.seq++;
    };
    await expect(store.save(receipt)).rejects.toThrow('Expired switch receipt');
    expect(receipt.persistenceFailed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a timed-out append ahead of later writes and skips expired waiters', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const pending = latch();
    const events: string[] = [];
    const { ports } = switchPorts({
      timeoutMs: 100,
      async save(receipt) {
        events.push('start:' + receipt.id);
        if (receipt.id === 'first') await pending.awaitOpen;
        events.push('end:' + receipt.id);
      },
    });
    const store = storage(ports, new AbortController().signal, new Journal());
    const write = (id: string) =>
      store.save({
        id,
        session: 'test',
        phase: 'waiting',
        authority: 'test',
        branch: 'main',
        revision: 1,
        from: {},
        to: {},
        retryable: false,
      });
    for (const id of ['first', 'expired']) {
      const timeout = expect(write(id)).rejects.toMatchObject({ name: 'TimeoutError' });
      await vi.advanceTimersByTimeAsync(100);
      await timeout;
    }
    const latest = write('latest');
    await vi.advanceTimersByTimeAsync(1);
    expect(events).toEqual(['start:first']);
    pending.open();
    await vi.advanceTimersByTimeAsync(1);
    await latest;
    expect(events).toEqual(['start:first', 'end:first', 'start:latest', 'end:latest']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares one timeout across retries even if the host ignores cancellation', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    let revision = 0;
    const { ports } = switchPorts({
      timeoutMs: 100,
      source: async () => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return { branch: 'main', revision: ++revision, settings: 'stable' };
      },
    });
    const store = storage(ports, new AbortController().signal, new Journal());
    const result = expect(store.read()).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(100);
    await result;
    expect(revision).toBe(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears a pending read deadline and preserves the member abort reason', async ({ onTestFinished }) => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const member = new AbortController();
    const { ports } = switchPorts({ source: () => new Promise(() => {}) });
    const store = storage(ports, new AbortController().signal, new Journal());
    const read = store.read({
      authority: 'test',
      from: {},
      to: {},
      ops: {},
      signal: member.signal,
      apply: async () => {},
      validate: async () => {},
    });
    expect(vi.getTimerCount()).toBe(1);
    member.abort(new Error('withdrawn'));
    await expect(read).rejects.toBe(member.signal.reason);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('correlated runtime switches', () => {
  const runtimeIntent = { key: 'runtime:voice', alwaysApply: true } as const;
  const voice = (enabled: boolean, apply: SessionSwitchRequest['apply']): Partial<SessionSwitchRequest> => ({
    runtimeIntent,
    irreversible: true,
    ops: { mode: enabled ? { kind: 'patch', add: ['voice'] } : { kind: 'patch', remove: ['voice'] } },
    apply,
  });

  it('rejects collisions before idle validation, joining or queue mutation without replacing the first outcome', async () => {
    const validate = vi.fn(async () => {});
    for (const stage of ['idle', 'joining', 'queued']) {
      const f = fixture({ quietMs: stage === 'joining' ? 50 : 0 });
      const first = stage === 'queued' ? await f.block() : await f.pick('first', { model: ['B'] });
      if (stage === 'idle') await first.settled;
      const before = f.service.outcomeDetail?.('first');
      const saved = f.saved.length;
      await expect(f.pick('first', { mode: ['other'] }, { validate })).rejects.toThrow('Duplicate');
      expect(f.service.outcomeDetail?.('first')).toEqual(before);
      expect(f.saved).toHaveLength(saved);
      expect(f.service.current()?.queued).toBeUndefined();
      f.resume.open();
      await first.settled;
      expect(f.live).toEqual({ model: ['B'] });
      await f.close();
    }
    expect(validate).not.toHaveBeenCalled();
  });

  it('runs the idle runtime action once and keeps runtime keys out of every public view', async () => {
    const f = fixture();
    const apply = vi.fn(async () => {
      throw new Error('unavailable');
    });
    const statuses: unknown[] = [];
    f.service.subscribe((status) => statuses.push(status));
    const admission = await f.pick('live', { mode: [] }, voice(false, apply));
    expect(admission.disposition).toBe('started');
    const settled = await admission.settled;
    expect(apply).toHaveBeenCalledOnce();
    expect(f.service.outcomeDetail?.('live')).toMatchObject({
      id: admission.id,
      terminalPhase: 'failed',
      collapsed: false,
      failedAxes: expect.arrayContaining(['runtime:voice']),
    });
    const other = fixture();
    const saved = structuredClone(f.saved.at(-1)!);
    saved.winners = { ...saved.winners, 'runtime:voice': { requestId: 'live', revision: 1 } };
    saved.outcomes![0]!.winners = saved.winners;
    other.restore(saved);
    for (const service of [f.service, other.service]) {
      expect(
        JSON.stringify([
          admission,
          settled,
          statuses,
          service.current(),
          service.outcome?.('live'),
          service.revisions?.(),
        ]),
      ).not.toContain('runtime:');
      expect(service.outcome?.('live')).not.toHaveProperty('terminalPhase');
    }
    await other.close();
    await f.close();
  });

  it('attaches an inverse pick to active settlement instead of applying either action', async () => {
    const f = fixture({ quietMs: 100 });
    const apply = vi.fn(async () => {});
    const first = await f.pick('on', { mode: ['voice'] }, voice(true, apply));
    const second = await f.pick('off', { mode: [] }, voice(false, apply));
    expect(second).toMatchObject({ id: first.id, status: 'unchanged', collapsed: true });
    expect(second.settled).toBe(first.settled);
    await second.settled;
    expect(f.service.outcomeDetail?.('off')).toMatchObject({ terminalPhase: 'complete', collapsed: true });
    expect(f.service.outcome?.('on')?.status).toBe('superseded');
    expect(apply).not.toHaveBeenCalled();
    await f.close();
  });

  it('runs only the last queued runtime action and correlates its own terminal phase', async () => {
    const f = fixture();
    const first = await f.block();
    const stale = vi.fn(async () => {});
    const apply = vi.fn(async () => {});
    await f.pick('old', { mode: [] }, voice(false, stale));
    const queued = await f.pick('new', { mode: [] }, voice(false, apply));
    expect(queued.disposition).toBe('queued');
    expect(f.service.outcomeDetail?.('new')?.terminalPhase).toBeUndefined();
    f.resume.open();
    await first.settled;
    await queued.settled;
    expect(stale).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledOnce();
    expect(f.service.outcomeDetail?.('new')).toMatchObject({ id: queued.id, terminalPhase: 'complete' });
    await f.close();
  });
  it('does not attribute a later sampler failure to an irreversible runtime action', async () => {
    const f = fixture({ quietMs: 50 });
    const apply = vi.fn(async () => {});
    const first = await f.pick('voice', { mode: ['voice'] }, voice(true, apply));
    const second = await f.pick(
      'sampler',
      { fast: ['true'] },
      {
        apply: async () => {
          throw new Error('sampler');
        },
      },
    );
    expect(second.id).toBe(first.id);
    expect((await first.settled).phase).toBe('failed');
    expect(apply).toHaveBeenCalledOnce();
    expect(f.service.outcomeDetail?.('voice')?.failedAxes).toEqual(['fast']);
    await f.close();
  });
});
