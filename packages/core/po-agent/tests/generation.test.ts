import { copyJson } from '@agimon-ai/po-contract/json';
import { describe, expect, it } from 'vitest';

import { Harness, createRegistry, LiveDoc, MemoryStorage, UsageDoc, startRun } from '../src/exports';
import {
  agent,
  scriptedModels,
  type Turn,
  answer,
  ctx,
  docs,
  openHarness,
  reopenable,
  reply,
  usage,
} from './harnessFixture';

/** A request that streams until its signal aborts, then ends aborted with its partial and spend. */
function preemptable(options: { ignoreAbort?: boolean } = {}) {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  let signal: AbortSignal | undefined;
  const turn: Turn = (stream, streamOptions) => {
    signal = streamOptions?.signal;
    started.resolve();
    if (options.ignoreAbort === true) {
      // The host dies before the continuation commits: the request answers only once the Harness is closing.
      void released.promise.then(() =>
        stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', content: [] }) }),
      );
      return;
    }
    streamOptions?.signal?.addEventListener(
      'abort',
      () =>
        stream.push({
          type: 'error',
          reason: 'aborted',
          error: reply('partial text', { stopReason: 'aborted', usage: usage(40) }),
        }),
      { once: true },
    );
  };
  return { turn, signal: () => signal, started: started.promise, release: () => released.resolve() };
}

describe('startRun (P3)', () => {
  it('is exported from the package entry and keeps or removes runFailure as asked', async () => {
    const { harness, lane } = await openHarness([]);
    try {
      const runIds = await lane.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, lane.id);
        live.runFailure = { taskId: 1 as never, inputs: [], reason: 'faulted' };
        await startRun(tx, lane.id, live, { inputs: [], first: undefined }, { keepFailure: true });
        const kept = live.runFailure !== undefined;
        const first = live.run!.runId;
        delete live.run;
        await startRun(tx, lane.id, live, { inputs: [], first: undefined });
        return { kept, removed: live.runFailure === undefined, distinct: first !== live.run!.runId };
      }, ctx);
      expect(runIds).toEqual({ kept: true, removed: true, distinct: true });
      await lane.abort(ctx);
    } finally {
      await harness.close(ctx);
    }
  });

  it('stamps placed input with the injected Harness clock, not the wall clock', async () => {
    const { harness, lane } = await openHarness([answer(reply('a'))], undefined, new MemoryStorage(), () => 42_000);
    try {
      await (await lane.submit({ type: 'input', content: 'one' }, ctx)).wait(ctx);
      const { messages } = await lane.context(ctx);
      const user = messages.find((message) => message.role === 'user');
      expect(user?.timestamp).toBe(42_000);
    } finally {
      await harness.close(ctx);
    }
  });
});

describe('Conversation.preemptRun (D8): a same-runId continuation', () => {
  it('keeps the partial and spend, places the targeted steer once, holds follow-ups, settles done, records no failure', async () => {
    const request = preemptable();
    const { harness, lane, requests, lifecycle } = await openHarness([request.turn, answer(reply('steered answer'))]);
    try {
      const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
      await request.started;
      const runId = (await docs(lane)).live.run!.runId!;
      const steer = await lane.submit(
        {
          type: 'input',
          content: 'steer',
          requestId: 'voice',
          hiddenContext: { role: 'user', content: 'private', timestamp: 1 },
          whenBusy: 'steer',
          expectedRunId: runId,
        },
        ctx,
      );
      const followUp = await lane.submit({ type: 'input', content: 'later', whenBusy: 'followUp' }, ctx);
      expect(await lane.preemptRun('not-this-run', ctx)).toBe('target_ended');

      // (d) the original prompt settles done with the continued run's answer, as does the steer.
      expect((await prompt.wait(ctx)).status).toBe('done');
      expect((await steer.wait(ctx)).status).toBe('done');
      // (b) the steer reached the model once, in the continuation request; (c) the follow-up did not.
      expect(requests[1]!.filter((content) => content === 'steer')).toHaveLength(1);
      expect(requests[1]).not.toContain('later');
      expect(requests[0]).not.toContain('private');
      expect(requests[1]?.slice(-2)).toEqual(['steer', 'private']);
      expect(lifecycle.filter((event) => event.requestId === 'voice')).toMatchObject([
        {
          submissionId: steer.id,
          status: 'placed',
          consumingRunId: runId,
          effectivePlacement: 'postTools',
          entryId: (await steer.status(ctx)).entry,
        },
        { submissionId: steer.id, status: 'done' },
      ]);
      expect((await followUp.wait(ctx)).status).toBe('done');
      expect(requests[2]).toContain('later');
      expect(lifecycle.filter((event) => event.submissionId === followUp.id)).toMatchObject([
        { status: 'placed', effectivePlacement: 'newRun', consumingRunId: expect.not.stringMatching(runId) },
        { status: 'done' },
      ]);
      // (a) the partial is an aborted assistant entry, and its spend is in pi.usage.
      const page = await lane.entries({}, 100, undefined, ctx);
      const aborted = page.items
        .flatMap((entry) => (entry.model ?? []) as readonly { role: string; stopReason?: string }[])
        .filter((message) => message.role === 'assistant' && message.stopReason === 'aborted');
      expect(aborted).toHaveLength(1);
      expect(JSON.stringify(aborted[0])).toContain('partial text');
      const spend = await lane.commit(
        async (tx) =>
          copyJson(await tx.doc(UsageDoc, lane.id)) as unknown as { models: Record<string, { totalTokens: number }> },
        ctx,
      );
      expect(Object.values(spend.models).reduce((sum, model) => sum + model.totalTokens, 0)).toBeGreaterThanOrEqual(40);
      // (e) no run failure; the steer joined the same run, the follow-up started the next one.
      const { live } = await docs(lane);
      expect(live.runFailure).toBeUndefined();
    } finally {
      await harness.close(ctx);
    }
  });

  it('signals only on a new committed admission, never on rollback or replay in the next request', async () => {
    const first = preemptable();
    const second = preemptable();
    const { harness, lane, requests } = await openHarness([first.turn, second.turn]);
    try {
      await lane.submit({ type: 'input', content: 'one' }, ctx);
      await first.started;
      const expectedRunId = (await docs(lane)).live.run!.runId!;
      const draft = { type: 'input', content: 'steer', whenBusy: 'steer', expectedRunId, requestId: 'once' } as const;
      await expect(lane.submit({ ...draft, placementGuard: 'revoked' }, ctx)).rejects.toThrow('revoked');
      await expect(
        lane.commit(async (tx) => {
          await lane.admit(tx, draft);
          throw new Error('rollback');
        }, ctx),
      ).rejects.toThrow('rollback');
      expect(first.signal()?.aborted).toBe(false);
      const id = await lane.commit(async (tx) => {
        const id = await lane.admit(tx, draft);
        expect(first.signal()?.aborted).toBe(false);
        return id;
      }, ctx);
      await second.started;
      expect(first.signal()?.aborted).toBe(true);
      expect((await lane.submit(draft, ctx)).id).toBe(id);
      expect(second.signal()?.aborted).toBe(false);
      expect(requests).toEqual([['one'], ['one', 'steer']]);
      expect(
        await lane.abortRun('stale', ctx, async () => {
          throw new Error('stale stop');
        }),
      ).toBe('target_ended');
      expect(second.signal()?.aborted).toBe(false);
      await lane.abortRun(expectedRunId, ctx);
      expect(second.signal()?.aborted).toBe(true);
      expect(requests).toHaveLength(2);
    } finally {
      await harness.close(ctx);
    }
  });

  it('(f) a crash before the continuation commit leaves the steer queued for one clean replay', async () => {
    const storage = reopenable(new MemoryStorage());
    const request = preemptable({ ignoreAbort: true });
    const first = await openHarness([request.turn], undefined, storage);
    const prompt = await first.lane.submit({ type: 'input', content: 'one' }, ctx);
    await request.started;
    const runId = (await docs(first.lane)).live.run!.runId!;
    const steer = await first.lane.submit(
      { type: 'input', content: 'steer', whenBusy: 'steer', expectedRunId: runId },
      ctx,
    );

    expect((await docs(first.lane)).inbox.items.map((item) => item.id)).toEqual([steer.id]);
    const closing = first.harness.close(ctx);
    request.release();
    await closing;

    const second = await openHarness([answer(reply('replayed'))], undefined, storage);
    try {
      // Replay: nothing of the preemption was durable, so the interrupted request retries as before it. Its answer has
      // no tool round, so the run's final boundary settles the run-bound steer `target_ended` exactly once (I5): it is
      // neither lost in the inbox nor sent to the model.
      expect((await (await second.harness.submission(prompt.id, ctx))!.wait(ctx)).status).toBe('done');
      expect(await (await second.harness.submission(steer.id, ctx))!.wait(ctx)).toMatchObject({
        status: 'unanswered',
        reason: 'target_ended',
      });
      expect((await docs(second.lane)).inbox.items).toEqual([]);
      expect(second.requests.flat()).not.toContain('steer');
      const page = await second.lane.entries({}, 100, undefined, ctx);
      expect(
        page.items
          .flatMap((entry) => (entry.model ?? []) as readonly { stopReason?: string }[])
          .some((m) => m.stopReason === 'aborted'),
      ).toBe(false);
      expect((await docs(second.lane)).live.runFailure).toBeUndefined();
    } finally {
      await second.harness.close(ctx);
    }
  });
});

it('applies a committed steer between preparation and provider start without sending a stale request', async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const registry = createRegistry();
  registry.install({
    name: 'barrier',
    hooks: [
      {
        task: 'pi.generation',
        handlers: {
          beforeRequest: async () => {
            entered.resolve();
            await release.promise;
          },
        },
      },
    ],
  });
  const { models, requests } = scriptedModels([]);
  const harness = await Harness.open(new MemoryStorage(), { registry, models }, ctx);
  try {
    const lane = await harness.root(ctx, { agent });
    const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
    await entered.promise;
    const expectedRunId = (await docs(lane)).live.run!.runId!;
    const steer = await lane.submit({ type: 'input', content: 'correction', whenBusy: 'steer', expectedRunId }, ctx);
    release.resolve();
    expect((await prompt.wait(ctx)).status).toBe('done');
    expect((await steer.wait(ctx)).status).toBe('done');
    expect(requests).toEqual([['one', 'correction']]);
  } finally {
    release.resolve();
    await harness.close(ctx);
  }
});

it.each(['reset', 'answer', 'failure'] as const)('expires targeted input exactly once when %s wins', async (winner) => {
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const turn: Turn = (stream) => {
    ready.resolve();
    void release.promise.then(() => {
      if (winner === 'answer') stream.push({ type: 'done', reason: 'stop', message: reply('answer') });
      else if (winner === 'failure')
        stream.push({
          type: 'error',
          reason: 'error',
          error: reply('', { stopReason: 'error', errorMessage: 'failure' }),
        });
      else stream.push({ type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted' }) });
    });
  };
  const { harness, lane, requests, lifecycle } = await openHarness([turn], {
    afterFailedRun: 'continue',
    retry: { maxRetries: 0 },
  });
  try {
    await lane.submit({ type: 'input', content: 'one' }, ctx);
    await ready.promise;
    const expectedRunId = (await docs(lane)).live.run!.runId!;
    const steer = await lane.submit({ type: 'input', content: 'targeted', whenBusy: 'steer', expectedRunId }, ctx);
    if (winner === 'reset') await lane.reset(undefined, ctx);
    const queued = await lane.submit({ type: 'input', content: 'next', whenBusy: 'followUp' }, ctx);
    release.resolve();
    expect(await steer.wait(ctx)).toMatchObject({ status: 'unanswered', reason: 'target_ended' });
    expect((await queued.wait(ctx)).status).toBe('done');
    expect(requests.flat()).not.toContain('targeted');
    expect(requests[1]).toContain('next');
    expect(lifecycle.filter((e) => e.submissionId === steer.id)).toHaveLength(1);
  } finally {
    release.resolve();
    await harness.close(ctx);
  }
});

it('keeps the latest unflushed partial and final usage when cancellation returns no text', async () => {
  const started = Promise.withResolvers<void>();
  const turn: Turn = (stream, options) => {
    stream.push({ type: 'start', partial: reply('in progress') });
    options?.signal?.addEventListener(
      'abort',
      () =>
        stream.push({
          type: 'error',
          reason: 'aborted',
          error: reply('', { content: [], stopReason: 'aborted', usage: usage(80) }),
        }),
      { once: true },
    );
    started.resolve();
  };
  const { harness, lane } = await openHarness([turn], { progress: { partialIntervalMs: 60_000 } });
  try {
    const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
    await started.promise;
    const runId = (await docs(lane)).live.run!.runId!;
    await lane.submit({ type: 'input', content: 'correction', whenBusy: 'steer' }, ctx);
    expect(await lane.preemptRun(runId, ctx)).toBe('preempted');
    expect((await prompt.wait(ctx)).status).toBe('done');
    const page = await lane.entries({}, 100, undefined, ctx);
    expect(page.items.flatMap((entry) => entry.model ?? [])).toContainEqual(
      expect.objectContaining({ stopReason: 'aborted', usage: usage(80), content: reply('in progress').content }),
    );
  } finally {
    await harness.close(ctx);
  }
});

it.each([false, true])('reopen after placement with Stop marked=%s never places a second copy', async (stop) => {
  const storage = reopenable(new MemoryStorage());
  const first = preemptable();
  const second = preemptable({ ignoreAbort: true });
  const host = await openHarness([first.turn, second.turn], undefined, storage);
  await host.lane.submit({ type: 'input', content: 'one' }, ctx);
  await first.started;
  const expectedRunId = (await docs(host.lane)).live.run!.runId!;
  const steer = await host.lane.submit({ type: 'input', content: 'correction', whenBusy: 'steer', expectedRunId }, ctx);
  await second.started;
  expect((await steer.status(ctx)).status).toBe('placed');
  if (stop) await host.lane.abort(ctx, { wait: 'none' });
  const closing = host.harness.close(ctx);
  second.release();
  await closing;
  const next = await openHarness([], undefined, storage);
  try {
    const outcome = await (await next.harness.submission(steer.id, ctx))!.wait(ctx);
    expect(outcome.status).toBe(stop ? 'unanswered' : 'done');
    expect(next.requests).toEqual(stop ? [] : [['one', 'correction']]);
    const users = (await next.lane.context(ctx)).messages.filter((m) => m.role === 'user').map((m) => m.content);
    expect(users).toEqual(['one', 'correction']);
    expect((await docs(next.lane)).inbox.items).toEqual([]);
  } finally {
    await next.harness.close(ctx);
  }
});

describe('generation context readiness', () => {
  it('resolves the agent and models after activation using the published registry', async () => {
    const entered = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<void>();
    const registry = createRegistry();
    const { models } = scriptedModels([answer(reply('ok'))]);
    let reads = 0;
    let rendered = false;
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        registry,
        models: () => {
          reads++;
          return models;
        },
        awaitContextReady: () => {
          entered.resolve();
          return ready.promise;
        },
      },
      ctx,
    );
    try {
      const lane = await harness.root(ctx, { agent });
      const prompt = await lane.submit({ type: 'input', content: 'one' }, ctx);
      await entered.promise;
      expect(reads).toBe(0);
      registry.install({
        name: 'activated',
        sections: [
          {
            key: 'late',
            render: () => {
              rendered = true;
              return 'active';
            },
          },
        ],
      });
      ready.resolve();
      expect((await prompt.wait(ctx)).status).toBe('done');
      expect(rendered).toBe(true);
    } finally {
      ready.resolve();
      await harness.close(ctx);
    }
  });

  it('settles admitted and queued inputs before close without replaying on restart', async () => {
    const storage = reopenable(new MemoryStorage());
    const ready = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const { models, requests } = scriptedModels([]);
    const harness = await Harness.open(
      storage,
      {
        registry: createRegistry(),
        models,
        awaitContextReady: () => {
          entered.resolve();
          return ready.promise;
        },
      },
      ctx,
    );
    const lane = await harness.root(ctx, { agent });
    const first = await lane.commit((tx) => lane.admit(tx, { type: 'input', content: 'one' }), ctx);
    await entered.promise;
    const second = await lane.commit(
      (tx) => lane.admit(tx, { type: 'input', content: 'two', whenBusy: 'followUp' }),
      ctx,
    );
    ready.reject(new Error('sensitive cause'));
    const expected = {
      status: 'unanswered',
      reason: 'context_preparation_failed',
      detail: 'Context preparation failed.',
    };
    for (const id of [first, second])
      expect(await (await harness.submission(id, ctx))!.wait(ctx)).toMatchObject(expected);
    await harness.close(ctx);
    const reopened = await Harness.open(storage, { registry: createRegistry(), models }, ctx);
    try {
      await (await reopened.root(ctx)).waitForIdle(ctx);
      for (const id of [first, second])
        expect(await (await reopened.submission(id, ctx))!.wait(ctx)).toMatchObject(expected);
      expect(requests).toEqual([]);
    } finally {
      await reopened.close(ctx);
    }
  });

  it('allows Stop during restored request readiness even if the host ignores cancellation', async () => {
    const storage = reopenable(new MemoryStorage());
    const request = preemptable({ ignoreAbort: true });
    const host = await openHarness([request.turn], undefined, storage);
    const prompt = await host.lane.submit({ type: 'input', content: 'one' }, ctx);
    await request.started;
    const closing = host.harness.close(ctx);
    request.release();
    await closing;
    const entered = Promise.withResolvers<AbortSignal>();
    const ready = Promise.withResolvers<void>();
    const { models, requests } = scriptedModels([]);
    const harness = await Harness.open(
      storage,
      {
        registry: createRegistry(),
        models,
        awaitContextReady: (signal) => {
          entered.resolve(signal);
          return ready.promise;
        },
      },
      ctx,
    );
    try {
      const lane = await harness.root(ctx);
      const outcome = (await harness.submission(prompt.id, ctx))!.wait(ctx);
      const signal = await entered.promise;
      await lane.abort(ctx);
      expect(signal.aborted).toBe(true);
      expect(await outcome).toMatchObject({ status: 'unanswered', reason: 'aborted' });
      expect(requests).toEqual([]);
    } finally {
      ready.resolve();
      await harness.close(ctx);
    }
  });
});
