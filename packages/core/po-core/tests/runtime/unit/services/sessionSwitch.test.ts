import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import type { SessionSwitchRequest } from '../../../../src/schemas/sessionSwitch';
import { switchDecision, switchStep } from '../../../../src/schemas/switchMachine';
import { bindGenerationContext, makeGenerationGate } from '../../../../src/server/generationGate';
import { switchModelSettings } from '../../../../src/server/sessionModelSwitch';
import { makeSessionSwitch, SwitchRouting, type SwitchReceipt } from '../../../../src/services/sessionSwitch';
import type { DirectHarnessRuntime } from '../../../../src/types/server/directHarnessRuntime';

bindGenerationContext(createNodePlatform().asyncContext);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture(timeoutMs?: number, batchLimit?: number, interactive?: boolean) {
  let branch = 'main';
  const context = { revision: 4, settings: 'help' };
  const release = vi.fn();
  const journal: SwitchReceipt[] = [];
  const summarize = vi.fn(
    async (
      _id: string,
      _instructions: string,
      _signal: AbortSignal,
      _begin: () => boolean,
    ): Promise<string | undefined> => 'checkpoint',
  );
  const wait = vi.fn(async (_signal: AbortSignal) => {});
  const errors: unknown[] = [];
  const canSkipCompaction = vi.fn(async () => true);
  const make = makeSessionSwitch({
    interactive,
    canSkipCompaction,
    quietMs: interactive === undefined ? undefined : 0,
    session: 'demo',
    timeoutMs,
    source: async () => ({ branch, ...context }),
    reserve: () => ({ waitForIdle: wait, release }),
    compact: summarize,
    checkpointCurrent: async (id) => id === 'checkpoint',
    async save(receipt) {
      journal.push(structuredClone(receipt));
    },
    applying: async (_id, apply) => apply(),
    applicationId: () => undefined,
    report: (error) => errors.push(error),
  });
  const coordinator = Effect.runSync(
    batchLimit === undefined
      ? make
      : Effect.provideService(make, SwitchRouting, {
          ...Effect.runSync(SwitchRouting),
          batchLimit,
          allowMode: ({ id }) => id !== 'restricted',
        }),
  );
  const validate = vi.fn(async () => {});
  const apply = vi.fn(async () => {});
  const request: SessionSwitchRequest = {
    from: { mode: [] },
    to: { mode: ['plan'] },
    authority: 'human',
    validate,
    apply,
  };
  return {
    ...coordinator,
    canSkipCompaction,
    context,
    request,
    apply,
    validate,
    release,
    summarize,
    journal,
    wait,
    errors,
    fork: () => {
      branch = 'other';
    },
  };
}

describe('session switch lifecycle', () => {
  it('settles unrelated selectors independently and retains the failed Help intent across restore', async () => {
    const f = fixture(undefined, undefined, true);
    const restarted = fixture(undefined, undefined, true);
    try {
      f.summarize.mockRejectedValueOnce(new Error('offline'));
      const first = await f.service.request({
        ...f.request,
        authority: 'mode:help',
        irreversible: true,
        from: { mode: ['help'] },
        to: { mode: [] },
      });
      const failure = {
        id: first.id,
        phase: 'failed',
        held: true,
        failedAxes: ['mode:help'],
        from: { mode: ['help'] },
        to: { mode: [] },
      };
      expect(await first.settled).toMatchObject({ ...failure, retryable: true });
      for (const key of ['thinking', 'profile', 'domains', 'fast', 'preset', 'model']) {
        const next = await f.service.request({
          ...f.request,
          requestId: key,
          from: { [key]: [] },
          to: { [key]: ['new'] },
        });
        expect(await next.settled).toMatchObject({ id: next.id, phase: 'complete', held: true, failedAxes: [] });
        expect(f.service.outcomeDetail?.(key)).toMatchObject({ terminalPhase: 'complete', failedAxes: [] });
        expect(f.service.current()).toMatchObject(failure);
      }
      expect(f.release).not.toHaveBeenCalledWith(true);
      expect(f.apply).toHaveBeenCalledTimes(6);
      restarted.restore(f.journal.at(-1)!);
      expect(restarted.service.current()).toMatchObject({ ...failure, restored: true, retryable: false });
      expect(restarted.service.outcomeDetail?.('model')).toMatchObject({ terminalPhase: 'complete', failedAxes: [] });
      await expect(restarted.service.retry(first.id)).rejects.toThrow(/Stale/);
      await restarted.service.dismiss?.(first.id);
      expect(restarted.release).toHaveBeenLastCalledWith(true);
      const retry = await f.service.retry(first.id);
      expect(await retry.settled).toMatchObject({ phase: 'complete', held: false });
      expect(f.apply).toHaveBeenCalledTimes(7);
      expect(f.summarize).toHaveBeenCalledTimes(6);
    } finally {
      await f.close();
      await restarted.close();
    }
  });
  it('keeps the domains hold when a later mode selection succeeds', async () => {
    const f = fixture(undefined, undefined, true);
    f.summarize.mockRejectedValueOnce(new Error('offline'));
    const first = await f.service.request({ ...f.request, from: { domains: [] }, to: { domains: ['code'] } });
    await first.settled;
    f.apply.mockImplementationOnce(async () => {
      f.context.settings = 'changed';
    });
    expect(await (await f.service.request(f.request)).settled).toMatchObject({ phase: 'complete', held: true });
    expect(f.service.current()).toMatchObject({ id: first.id, failedAxes: ['domains'], retryable: false });
    expect(f.service.current()?.canSkipCompaction).toBeFalsy();
    await expect(f.service.retry(first.id, undefined, true)).rejects.toThrow(/Stale/);
    await f.service.dismiss?.(first.id);
    expect(f.release).toHaveBeenLastCalledWith(true);
    await f.close();
  });
  it('isolates explicit skip, rechecks fit at apply, and queues later picks behind it', async () => {
    const f = fixture(undefined, undefined, true);
    f.summarize.mockRejectedValueOnce(new Error('offline'));
    const first = await f.service.request(f.request);
    expect(await first.settled).toMatchObject({ compactionFailed: true, canSkipCompaction: true });
    const idle = deferred<void>();
    f.wait.mockReturnValueOnce(idle.promise);
    const skip = await f.service.retry(first.id, 'skip', true);
    const more = await f.service.request({ ...f.request, from: { domains: [] }, to: { domains: ['code'] } });
    expect(more.id).not.toBe(skip.id);
    idle.resolve();
    expect(await skip.settled).toMatchObject({ phase: 'complete', to: f.request.to });
    expect(await more.settled).toMatchObject({ phase: 'complete' });
    expect(f.canSkipCompaction).toHaveBeenCalledTimes(2);
    expect(f.summarize).toHaveBeenCalledTimes(2);
    expect(f.apply).toHaveBeenCalledTimes(2);
    await f.close();
  });
  it('fails closed if the skip check changes before apply', async () => {
    const f = fixture(undefined, undefined, true);
    f.summarize.mockRejectedValueOnce(new Error('offline'));
    const first = await f.service.request(f.request);
    await first.settled;
    f.canSkipCompaction.mockResolvedValue(false);
    const skip = await f.service.retry(first.id, undefined, true);
    expect(await skip.settled).toMatchObject({ phase: 'failed', held: true });
    expect(f.apply).not.toHaveBeenCalled();
    await f.close();
  });
  it.each(['approval', 'aborted', 'sealed', 'headless', 'fit', 'validation', 'apply'])(
    'does not bypass %s restrictions',
    async (kind) => {
      const f = fixture(undefined, undefined, kind !== 'headless');
      const controller = new AbortController();
      if (kind === 'validation') f.wait.mockRejectedValueOnce(new Error('busy'));
      else if (kind === 'apply') f.apply.mockRejectedValueOnce(new Error('uncertain'));
      else
        f.summarize.mockImplementationOnce(async (_id, _text, _signal, begin) => {
          if (kind === 'sealed') begin();
          throw new Error('offline');
        });
      if (kind === 'fit') f.canSkipCompaction.mockResolvedValue(false);
      const first = await f.service.request({
        ...f.request,
        irreversible: true,
        signal: controller.signal,
        approvedPlan: kind === 'approval' ? { path: 'plan', sha256: 'abc' } : undefined,
      });
      const failure = await first.settled;
      expect(failure.phase).toBe('failed');
      expect(!!failure.canSkipCompaction).toBe(kind === 'aborted');
      expect(failure.retryable).toBe(!['approval', 'sealed', 'apply'].includes(kind));
      if (kind === 'aborted') controller.abort();
      await expect(f.service.retry(first.id, undefined, true)).rejects.toThrow();
      if (!failure.retryable || kind === 'aborted') await expect(f.service.retry(first.id)).rejects.toThrow();
      expect(f.apply).toHaveBeenCalledTimes(kind === 'apply' ? 1 : 0);
      await f.close();
    },
  );
  it('runs the admitted switch outside the released sender lease', async () => {
    const f = fixture();
    const provider = makeGenerationGate();
    const resume = deferred<void>();
    f.wait.mockImplementationOnce(() => resume.promise);
    f.apply.mockImplementationOnce(async () => {
      await provider.invoke(() => undefined);
    });
    const admission = await makeGenerationGate().request('switch', () => f.service.request(f.request));
    resume.resolve();
    expect((await admission.settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledOnce();
    await f.close();
  });

  it('returns the next phase and decision together for live and durable transitions', () => {
    expect(switchStep('waiting', { type: 'begin', changed: false, approved: false })).toEqual({
      phase: 'complete',
      decision: 'unchanged',
    });
    expect(switchStep('compacting', 'reverse')).toEqual({ phase: 'waiting', decision: 'collapse' });
    expect(switchStep('compacting', 'pick', true)).toEqual({ phase: 'waiting', decision: 'supersede' });
    expect(switchStep('compacting', 'pick', false)).toEqual({ phase: 'compacting', decision: 'coalesce' });
    expect(switchStep('applying', 'reverse')).toEqual({ phase: 'applying', decision: 'queue' });
    expect(switchStep('failed', 'pick')).toEqual({ phase: 'waiting', decision: 'start' });
  });

  it('routes every live phase and combination of admission facts', () => {
    for (const phase of ['waiting', 'compacting', 'applying'] as const) {
      for (let bits = 0; bits < 32; bits++) {
        const [queued, collapsed, sealed, isolated, full] = [1, 2, 4, 8, 16].map((bit) => !!(bits & bit)) as [
          boolean,
          boolean,
          boolean,
          boolean,
          boolean,
        ];
        const expected = queued && isolated ? 'handoff' : bits || phase === 'applying' ? 'queue' : 'join';
        expect(switchDecision(phase, { type: 'admit', queued, collapsed, sealed, isolated, full })).toBe(expected);
      }
    }
  });
  it('never retries a successful, cancelled, committing, restricted or unpersisted switch', () => {
    for (const phase of ['waiting', 'compacting', 'applying'] as const) {
      for (let bits = 0; bits < 32; bits++) {
        const outcome = switchDecision(phase, {
          type: 'finish',
          success: !!(bits & 1),
          persistenceFailed: !!(bits & 2),
          cancelled: !!(bits & 4),
          committing: !!(bits & 8),
          restricted: !!(bits & 16),
        });
        expect(outcome).toBe((bits & 3) === 1 ? 'complete' : bits === 0 ? 'retryable' : 'failed');
      }
    }
  });
  it('applies an injected routing limit only to its coordinator', async () => {
    const limited = fixture(undefined, 1);
    const standard = fixture();
    const idle = deferred<void>();
    try {
      for (const f of [limited, standard]) {
        const facts = { id: 'restricted', enabled: true, active: false, available: true, supported: true };
        expect(f.service.routeMode?.(facts)).toBe(f === standard ? 'invoke' : 'unavailable');
        f.wait.mockReturnValue(idle.promise);
        const first = await f.service.request(f.request);
        const next = await f.service.request({ ...f.request, from: { fast: ['false'] }, to: { fast: ['true'] } });
        expect(next.id === first.id).toBe(f === standard);
      }
    } finally {
      idle.resolve();
      await Promise.all([limited.close(), standard.close()]);
    }
  });
  it('switches Help off when compaction only republishes context, but rejects changed settings', async () => {
    for (const changed of [false, true]) {
      const f = fixture();
      try {
        f.summarize.mockImplementationOnce(async () => {
          f.context.revision = 258;
          if (changed) f.context.settings = 'other';
          return 'checkpoint';
        });
        const admission = await f.service.request({
          ...f.request,
          authority: 'mode:help',
          from: { mode: ['help'] },
          to: { mode: [] },
        });
        expect(await admission.settled).toMatchObject({ phase: changed ? 'failed' : 'complete' });
        expect(f.apply).toHaveBeenCalledTimes(changed ? 0 : 1);
        expect(f.release).toHaveBeenCalledWith(!changed);
        if (changed) await expect(f.service.retry(admission.id)).rejects.toThrow(/Stale/);
      } finally {
        await f.close();
      }
    }
  });
  it('acknowledges while busy, joins duplicates and other axes, and commits exactly once after settlement', async () => {
    const f = fixture();
    const idle = deferred<void>();
    const summary = deferred<string>();
    f.wait.mockReturnValue(idle.promise);
    f.summarize.mockReturnValue(summary.promise);
    const first = await f.service.request(f.request);
    expect(first.status).toBe('accepted');
    expect(f.service.current()?.phase).toBe('waiting');
    expect((await f.service.request({ ...f.request })).id).toBe(first.id);
    expect((await f.service.request({ ...f.request, from: { fast: ['false'] }, to: { fast: ['true'] } })).id).toBe(
      first.id,
    );
    expect(f.summarize).not.toHaveBeenCalled();
    idle.resolve();
    await vi.waitFor(() => expect(f.summarize).toHaveBeenCalledTimes(1));
    expect(f.service.current()?.phase).toBe('compacting');
    expect(f.summarize.mock.calls[0]![1]).toContain('"added":["plan"]');
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.release).not.toHaveBeenCalled();
    summary.resolve('checkpoint');
    expect((await first.settled).phase).toBe('complete');
    // One apply for the deduplicated Plan request, one for the joined Fast request.
    expect(f.apply).toHaveBeenCalledTimes(2);
    expect(f.release).toHaveBeenCalledWith(true);
    expect(f.journal.at(-1)).toMatchObject({ phase: 'complete', checkpoint: 'checkpoint' });
    await f.close();
  });
  it('shares one checkpoint for rapid mode, domain and preset changes, including retry', async () => {
    const f = fixture();
    const extra = vi.fn(async () => {});
    const oldPreset = vi.fn(async () => {});
    const newPreset = vi.fn(async () => {});
    f.summarize.mockRejectedValueOnce(new Error('temporarily offline'));
    const first = await f.service.request(f.request);
    const additions = await Promise.all([
      f.service.request({ ...f.request, authority: 'help', to: { mode: ['help'] }, apply: extra }),
      f.service.request({ ...f.request, from: { domains: [] }, to: { domains: ['code'] }, apply: extra }),
      f.service.request({ ...f.request, from: { preset: ['dev'] }, to: { preset: ['old'] }, apply: oldPreset }),
      f.service.request({ ...f.request, from: { preset: ['dev'] }, to: { preset: ['work'] }, apply: newPreset }),
    ]);
    expect(additions.every(({ id }) => id === first.id)).toBe(true);
    await expect(first.settled).resolves.toMatchObject({ phase: 'failed', retryable: true });
    expect(f.summarize).toHaveBeenCalledOnce();
    expect(extra).not.toHaveBeenCalled();
    const retry = await f.service.retry(first.id);
    const to = { mode: ['plan', 'help'], domains: ['code'], preset: ['work'] };
    await expect(retry.settled).resolves.toMatchObject({ phase: 'complete', to });
    expect(f.summarize).toHaveBeenCalledTimes(2);
    for (const [, text] of f.summarize.mock.calls)
      expect(JSON.parse(text.slice('[po-settings-switch]'.length)).to).toEqual(to);
    expect(f.apply).toHaveBeenCalledOnce();
    expect(extra).toHaveBeenCalledTimes(2);
    expect(oldPreset).not.toHaveBeenCalled();
    expect(newPreset).toHaveBeenCalledOnce();
    await f.close();
  });

  it('holds prompts on cancellation and retries the unchanged checkpoint without paying twice', async () => {
    const f = fixture();
    f.summarize.mockImplementationOnce(async () => {
      f.service.cancel();
      return 'checkpoint';
    });
    const first = await f.service.request(f.request);
    expect(await first.settled).toMatchObject({ phase: 'failed', retryable: true });
    expect(f.release).toHaveBeenCalledWith(false);
    expect(f.apply).not.toHaveBeenCalled();
    const retry = await f.service.retry(first.id);
    expect((await retry.settled).phase).toBe('complete');
    expect(f.summarize).toHaveBeenCalledTimes(1);
    await f.close();
  });
  it('does not treat a declined summary or branch change as permission to apply', async () => {
    const f = fixture();
    f.summarize.mockRejectedValueOnce(new Error('declined'));
    const first = await f.service.request(f.request);
    expect((await first.settled).phase).toBe('failed');
    f.summarize.mockImplementationOnce(async () => {
      f.fork();
      return 'checkpoint';
    });
    expect((await (await f.service.retry(first.id)).settled).phase).toBe('failed');
    expect(f.apply).not.toHaveBeenCalled();
    await f.close();
  });
  it('skips unchanged settings and permits a verified empty prefix', async () => {
    const f = fixture();
    expect((await f.service.request({ ...f.request, to: f.request.from })).status).toBe('unchanged');
    expect(f.summarize).not.toHaveBeenCalled();
    f.summarize.mockResolvedValueOnce(undefined);
    expect((await (await f.service.request(f.request)).settled).phase).toBe('complete');
    expect(f.apply).toHaveBeenCalledTimes(1);
    await f.close();
  });
  it('stamps every saved receipt and the current status with the injected clock', async () => {
    const f = fixture();
    expect((await (await f.service.request(f.request)).settled).phase).toBe('complete');
    expect(f.journal.length).toBeGreaterThan(1);
    for (const receipt of f.journal) expect(receipt.timestamp).toEqual(expect.any(Number));
    expect(f.service.current()?.timestamp).toBe(f.journal.at(-1)!.timestamp);
    await f.close();
  });
  it('does not replay an uncertain application on recovery', async () => {
    const f = fixture();
    f.apply.mockRejectedValueOnce(new Error('lost acknowledgement'));
    const first = await f.service.request(f.request);
    expect(await first.settled).toMatchObject({ phase: 'failed', retryable: false });
    const restarted = fixture();
    restarted.restore(f.journal.find((item) => item.phase === 'applying')!);
    expect(restarted.service.current()).toMatchObject({ phase: 'failed', retryable: false });
    expect(restarted.release).toHaveBeenCalledWith(false);
    await expect(restarted.service.retry(first.id)).rejects.toThrow(/Stale/);
    expect(f.apply).toHaveBeenCalledTimes(1);
    await restarted.close();
    await f.close();
  });
  it('aborts a slow idle wait without applying', async () => {
    const f = fixture(15);
    f.wait.mockImplementation(
      async (signal) =>
        new Promise<void>((_resolve, reject) => {
          signal.throwIfAborted();
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    );
    const result = await f.service.request(f.request);
    expect((await result.settled).phase).toBe('failed');
    expect(f.apply).not.toHaveBeenCalled();
    await f.close();
  });
});

describe('session model and sampler requests', () => {
  const current = { provider: 'openai-codex', id: 'old' };
  const model = { ...current, id: 'new' };
  function adapter(f: ReturnType<typeof fixture>) {
    const write = vi.fn(async () => {});
    const runtime = {
      settingsSwitch: f.service,
      readAgentSelection: async () => ({ model: current, thinkingLevel: 'low' }),
      availableModels: async () =>
        [model, current].map((item) => ({ ...item, api: 'openai-codex-responses', reasoning: true })),
      readState: async () => ({ fastMode: false }),
      setModel: write,
      setThinkingLevel: write,
      setFastMode: write,
    } as unknown as DirectHarnessRuntime;
    return { runtime, write };
  }
  it.each([{ model }, { thinkingLevel: 'high' as const }, { fast: true }, { model, thinkingLevel: 'medium' as const }])(
    'applies %j with a checkpoint only for model changes',
    async (change) => {
      const f = fixture();
      const { runtime, write } = adapter(f);
      const summary = deferred<string>();
      f.summarize.mockReturnValue(summary.promise);
      const admitted = await switchModelSettings(runtime, change, 'test');
      expect(admitted?.status).toBe('accepted');
      expect(write).not.toHaveBeenCalled();
      const finished = deferred<void>();
      f.service.subscribe((status) => {
        if (status.phase === 'complete') finished.resolve();
      });
      summary.resolve('checkpoint');
      await finished.promise;
      expect(write).toHaveBeenCalledTimes(Object.keys(change).length);
      expect(f.summarize).toHaveBeenCalledTimes(change.model ? 1 : 0);
      await f.close();
    },
  );
  it('rejects an unavailable provider before requesting a summary', async () => {
    const f = fixture();
    const { runtime, write } = adapter(f);
    await expect(switchModelSettings(runtime, { model: { ...model, provider: 'missing' } }, 'test')).rejects.toThrow(
      'unavailable',
    );
    expect(write).not.toHaveBeenCalled();
    expect(f.summarize).not.toHaveBeenCalled();
    await f.close();
  });
});
