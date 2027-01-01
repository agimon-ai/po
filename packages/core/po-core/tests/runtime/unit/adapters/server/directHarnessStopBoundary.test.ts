import { GenerationTask, hook, LiveDoc, MemoryStorage } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { expect, it, vi } from 'vitest';

import { createDirectHarnessRuntime } from '../../../../../src/server/directHarnessRuntime';
import * as admission from '../../../../../src/server/directHarnessRuntimeAdmission';
import * as dispatch from '../../../../../src/services/modelDispatch';
import { childRuntimeMethods } from '../../../../../src/systems/child/adapters/headlessChildRuntime';
import { resolveHumanIdentity, steeringOperator } from '../../../../support/steeringOperator';

const model: Model<Api> = {
  id: 'lifecycle-model',
  name: 'Lifecycle model',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 256,
};

function message(text: string): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    stopReason: 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

// Let the provider finish before preemption, but hold classification until both inputs are queued.
async function openAtResult() {
  const ready = deferred<void>();
  const release = deferred<void>();
  const create = dispatch.createModelDispatch;
  const capture = vi.spyOn(dispatch, 'createModelDispatch').mockImplementationOnce((source, options) => {
    const models = create(source, options);
    return {
      ...models,
      streamSimple(...args) {
        const stream = models.streamSimple(...args);
        const result = stream.result.bind(stream);
        vi.spyOn(stream, 'result').mockImplementationOnce(async () => {
          const message = await result();
          ready.resolve();
          await release.promise;
          return message;
        });
        return stream;
      },
    };
  });
  try {
    const harness = await open();
    const submitSteer = async (text: string, runId: string) => {
      await ready.promise;
      const submit = vi.spyOn(harness.scope, 'submitInput');
      try {
        await harness.runtime.steer(text, undefined, runId, steeringOperator);
        return await submit.mock.results[0]!.value;
      } finally {
        submit.mockRestore();
      }
    };
    return { ...harness, submitSteer, release: () => release.resolve() };
  } finally {
    capture.mockRestore();
  }
}

async function open(storage = new MemoryStorage(), resume = false) {
  const requests = Array.from({ length: 3 }, () =>
    deferred<{
      answer: () => void;
      fail: () => void;
      signal: AbortSignal | undefined;
    }>(),
  );
  let index = 0;
  const streamSimple: Models['streamSimple'] = (_model, _context, options) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message('pending') });
    options?.signal?.addEventListener(
      'abort',
      () =>
        stream.push({
          type: 'error',
          reason: 'aborted',
          error: { ...message('aborted'), stopReason: 'aborted' },
        }),
      { once: true },
    );
    requests[index++]!.resolve({
      answer: () => stream.push({ type: 'done', reason: 'stop', message: message('answer') }),
      fail: () =>
        stream.push({
          type: 'error',
          reason: 'error',
          error: { ...message('failed'), stopReason: 'error', errorMessage: 'provider failed' },
        }),
      signal: options?.signal,
    });
    return stream;
  };
  const models = {
    getModels: () => [model],
    getModel: () => model,
    getAvailable: async () => [model],
    streamSimple,
    getAuth: vi.fn(),
  } as unknown as Models;
  // Observe the real lane so we can pause a handoff without replacing any storage or scheduler decisions.
  const capture = vi.spyOn(admission, 'createAbort');
  try {
    const runtime = await createDirectHarnessRuntime({
      resolveHumanIdentity,
      platform: createNodePlatform(),
      cwd: '/tmp',
      durableStorage: storage,
      resume,
      models,
      model,
    });
    const scope = capture.mock.calls[0]![0];
    const live = async () => (await scope.harness.snapshot(LiveDoc, scope.conversation.id, scope.context))?.run;
    const close = async () => {
      await runtime.dispose();
      await storage.close(BACKGROUND_CONTEXT);
    };
    return {
      runtime,
      scope,
      live,
      first: requests[0]!.promise,
      second: requests[1]!.promise,
      third: requests[2]!.promise,
      close,
    };
  } finally {
    capture.mockRestore();
  }
}

it.each(['abort mark', 'placement', 'scoped wake'] as const)(
  'reopens the exact committed prefix at %s',
  async (cut) => {
    const tracked = cut === 'scoped wake' ? 'scoped-wake:tracked' : 'tracked';
    const source = new MemoryStorage();
    const image = new MemoryStorage();
    const prepare = source.prepareCommit.bind(source);
    let captured = false;
    // Mirror only applied writes. Stop copying before the source receives the commit acknowledgement.
    vi.spyOn(source, 'prepareCommit').mockImplementation((...args) => {
      const result = prepare(...args);
      return {
        ...result,
        apply() {
          const seq = result.apply();
          if (!captured) {
            image.prepareCommit(result.writes, seq).apply();
            captured = result.writes.some((w) =>
              cut === 'abort mark'
                ? w.type === 'task' && w.value.abortRequested
                : w.type === 'submission' && w.value.requestId === tracked && w.value.status === 'placed',
            );
          }
          return seq;
        },
      };
    });
    const a = await open(source);
    let target: string | undefined;
    try {
      if (cut === 'abort mark') {
        await a.runtime.submitPrompt('active');
        await a.first;
        target = (await a.live())!.runId;
        await a.runtime.enqueueAutomatic('held after crash');
        await Promise.all([a.runtime.abort(target), a.runtime.abort(target)]);
      } else {
        await a.runtime.submitInternalMessage('one peer input', 'followUp', tracked);
        const request = await a.first;
        target = (await a.live())!.runId;
        request.answer();
      }
      expect(captured).toBe(true);
    } finally {
      await a.close();
    }
    const b = await open(image, cut === 'scoped wake');
    const release = deferred<void>();
    const ending = deferred<unknown>();
    try {
      expect(target).toBeTruthy();
      expect((await b.live())?.runId).toBe(target);
      if (cut === 'abort mark')
        b.runtime.onEvent(async (event) => {
          if (event.type === 'run_end') {
            ending.resolve(event);
            await release.promise;
          }
        });
      await b.runtime.recover();
      if (cut === 'scoped wake') {
        await b.runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
        expect(await b.live()).toBeUndefined();
        return;
      }
      if (cut === 'abort mark') {
        expect(await ending.promise).toMatchObject({ runId: target, aborted: true });
        expect(await b.live()).toBeUndefined();
        expect((await b.runtime.readLifecycle()).operation).not.toBeNull();
        release.resolve();
        await b.scope.eventsSettled;
        expect(await b.runtime.readLifecycle()).toMatchObject({
          operation: null,
          holdReason: 'stopped',
          queue: [{ text: 'held after crash' }],
        });
        await b.runtime.abort(target);
        expect(await b.live()).toBeUndefined();
        await b.runtime.resumeQueue();
      } else {
        await b.runtime.submitInternalMessage('one peer input', 'followUp', 'tracked');
        expect(
          (await b.runtime.readEntries()).entries.filter((entry) => JSON.stringify(entry).includes('one peer input')),
        ).toHaveLength(1);
      }
      (await b.first).answer();
      await b.runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
    } finally {
      release.resolve();
      await b.close();
    }
  },
);

it.each(['followUp', 'handoff'] as const)('fences a delayed %s on the same line as Stop', async (kind) => {
  const { runtime, scope, first, second, live, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  try {
    const active = await runtime.submitPrompt('run A');
    await first;
    const id = (await live())!.runId!;
    const commit = runtime.lane.commit.bind(runtime.lane);
    vi.spyOn(runtime.lane, 'commit').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return commit(...args);
    });
    const admission =
      kind === 'followUp'
        ? runtime.followUp('retained input')
        : scope.enqueue('retained input', undefined, 'followUp', false);
    await entered.promise;
    await Promise.all([runtime.abort(id), runtime.abort(id)]);
    release.resolve();
    await admission;
    await active.settled;
    await scope.dispatch();
    expect(await live()).toBeUndefined();
    expect(await runtime.readLifecycle()).toMatchObject({ holdReason: 'stopped', heldMessageCount: 1 });
    expect(JSON.stringify(await runtime.readEntries())).not.toContain('retained input');
    await runtime.resumeQueue();
    (await second).answer();
    await runtime.lane.waitForIdle(BACKGROUND_CONTEXT);
    expect(JSON.stringify(await runtime.readEntries()).match(/retained input/g)).toHaveLength(1);
  } finally {
    release.resolve();
    await close();
  }
});

it.each(['before lookup', 'before commit'])('rejects an earlier cleanup Stop delayed %s', async (delay) => {
  const { runtime, scope, first, second, close } = await open();
  const write = deferred<void>();
  const reached = deferred<void>();
  const a = { entered: deferred<void>(), release: deferred<void>() };
  const b = { entered: deferred<void>(), release: deferred<void>() };
  let listener = a;
  runtime.onEvent(async (event) => {
    if (event.type !== 'run_end') return;
    listener.entered.resolve();
    await listener.release.promise;
  });
  try {
    const original = await runtime.submitPrompt('First');
    (await first).answer();
    await a.entered.promise;
    const stale = (await runtime.readLifecycle()).operation!.id;
    if (delay === 'before commit') {
      const writable = scope.writable;
      vi.spyOn(scope, 'writable').mockImplementationOnce(async (work) => {
        reached.resolve();
        await write.promise;
        return writable(work);
      });
    }
    const pending = delay === 'before commit' ? runtime.abort(stale) : undefined;
    if (pending) await reached.promise;
    a.release.resolve();
    await original.settled;
    listener = b;
    const successor = await runtime.submitPrompt('Second');
    (await second).answer();
    await b.entered.promise;
    const before = await runtime.readLifecycle();
    const current = before.operation!.id;
    write.resolve();
    await (pending ?? runtime.abort(stale));
    expect(await runtime.readLifecycle()).toEqual(before);
    expect(current).not.toBe(stale);
    await runtime.abort(current);
    expect((await runtime.readLifecycle()).holdReason).toBe('stopped');
    b.release.resolve();
    await successor.settled;
  } finally {
    write.resolve();
    a.release.resolve();
    b.release.resolve();
    await close();
  }
});

it('cancels only the submitted prompt, never an unrelated running turn', async () => {
  const { runtime, first, second, close } = await open();
  try {
    const original = await runtime.submitPrompt('original');
    const a = await first;
    const queued = await runtime.submitPrompt('withdraw me', undefined, 'steer');
    await queued.cancel!();
    expect(a.signal?.aborted).toBe(false);
    a.answer();
    await Promise.all([original.settled, queued.settled]);
    expect(JSON.stringify(await runtime.readEntries())).not.toContain('withdraw me');
    const next = await runtime.submitPrompt('successor');
    const b = await second;
    const before = await runtime.readLifecycle();
    await original.cancel!();
    expect(await runtime.readLifecycle()).toEqual(before);
    expect(b.signal?.aborted).toBe(false);
    await next.cancel!();
    expect(b.signal?.aborted).toBe(true);
    await next.settled;
  } finally {
    await close();
  }
});

it('withdraws a switch-held prompt without stopping the switch or its other prompts', async () => {
  const { runtime, first, close } = await open();
  try {
    const gate = runtime.reserveSettingsSwitch!('waiting');
    const unwanted = await runtime.submitPrompt('withdraw this');
    const retained = await runtime.submitPrompt('retained');
    const removed = expect(unwanted.settled).rejects.toThrow('removed');
    await unwanted.cancel!();
    await removed;
    expect(await runtime.readLifecycle()).toMatchObject({ holdReason: 'switch_pending', heldMessageCount: 1 });
    gate.release(true);
    (await first).answer();
    await retained.settled;
    const entries = JSON.stringify(await runtime.readEntries());
    expect(entries).not.toContain('withdraw this');
    expect(entries).toContain('retained');
  } finally {
    await close();
  }
});

it('withdraws a switch-held prompt during a pending handoff before it reaches the journal', async () => {
  const { runtime, scope, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  try {
    const gate = runtime.reserveSettingsSwitch!('waiting');
    const prompt = await runtime.submitPrompt('cancel during claim');
    const commit = runtime.lane.commit.bind(runtime.lane);
    vi.spyOn(runtime.lane, 'commit').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return commit(...args);
    });
    gate.release(true);
    await entered.promise;
    expect(scope.handingOff.size).toBe(1);
    await prompt.cancel!();
    release.resolve();
    await scope.dispatch();
    expect(JSON.stringify(await runtime.readEntries())).not.toContain('cancel during claim');
    await expect(prompt.settled).rejects.toThrow('removed');
  } finally {
    release.resolve();
    await close();
  }
});

it.each(['active', 'finished'])('cancels only the %s switch-held prompt after handoff', async (state) => {
  const { runtime, first, second, close } = await open();
  try {
    const gate = runtime.reserveSettingsSwitch!('waiting');
    const prompt = await runtime.submitPrompt('held until release');
    gate.release(true);
    const owner = await first;
    if (state === 'active') {
      await prompt.cancel!();
      expect(owner.signal?.aborted).toBe(true);
      await prompt.settled;
      return;
    }
    owner.answer();
    await prompt.settled;
    const next = await runtime.submitPrompt('successor');
    const successor = await second;
    const before = await runtime.readLifecycle();
    await prompt.cancel!();
    expect(successor.signal?.aborted).toBe(false);
    expect(await runtime.readLifecycle()).toEqual(before);
    successor.answer();
    await next.settled;
  } finally {
    await close();
  }
});
it.each(['Stop', 'compaction'])('fences a manual compaction when %s commits first', async (winner) => {
  const { runtime, scope, first, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  const reached = deferred<void>();
  const write = deferred<void>();
  scope.options.beforeCompaction = async () => {
    entered.resolve();
    await release.promise;
    return { compaction: { summary: 'summary', tokensBefore: 10, retainedTail: [] } };
  };
  try {
    await runtime.appendMessage({ role: 'user', content: 'old context', timestamp: 1 });
    await runtime.appendMessage({ role: 'user', content: 'recent context', timestamp: 2 });
    const compacted = runtime.compact();
    await entered.promise;
    const target = (await runtime.readLifecycle()).operation!;
    expect(target.kind).toBe('compaction');
    if (winner === 'Stop') {
      const pending = runtime.abort(target.id);
      await vi.waitFor(async () =>
        expect(await runtime.readLifecycle()).toMatchObject({ paused: true, holdReason: 'stopped' }),
      );
      release.resolve();
      await Promise.all([pending, compacted]);
      expect(await runtime.readLifecycle()).toMatchObject({ paused: true, holdReason: 'stopped', operation: null });
      return;
    }
    const writable = scope.writable;
    vi.spyOn(scope, 'writable').mockImplementationOnce(async (work) => {
      reached.resolve();
      await write.promise;
      return writable(work);
    });
    const pending = runtime.abort(target.id);
    await reached.promise;
    release.resolve();
    await compacted;
    const successor = await runtime.submitPrompt('After compaction');
    const request = await first;
    const before = await runtime.readLifecycle();
    write.resolve();
    await pending;
    expect(request.signal?.aborted).toBe(false);
    expect(await runtime.readLifecycle()).toEqual(before);
    request.answer();
    await successor.settled;
  } finally {
    write.resolve();
    release.resolve();
    await close();
  }
});

it.each(['remove', 'clear', 'stop'] as const)(
  'honors %s of a staged replacement while the old listener is settling',
  async (action) => {
    const { runtime, first, live, close } = await open();
    const entered = deferred<void>();
    const release = deferred<void>();
    runtime.onEvent(async (event) => {
      if (event.type !== 'run_end') return;
      entered.resolve();
      await release.promise;
    });
    try {
      const active = await runtime.submitPrompt('active');
      await first;
      const replacing = runtime.submitUserPrompt('withdrawn replacement');
      await entered.promise;
      const [item] = (await runtime.readLifecycle()).queue;
      expect(item?.text).toBe('withdrawn replacement');
      if (action === 'remove') expect(await runtime.removeQueued(item!.id)).toBe('removed');
      else if (action === 'clear') await runtime.clearQueue();
      else await runtime.abort();
      release.resolve();
      await expect(replacing).rejects.toThrow(action === 'stop' ? 'held' : 'removed');
      const state = await runtime.readLifecycle();
      if (action === 'stop') expect(state).toMatchObject({ holdReason: 'stopped', queue: [{ id: item!.id }] });
      else expect(state.queue).toEqual([]);
      await active.settled;
      expect(await live()).toBeUndefined();
      expect(JSON.stringify(await runtime.readEntries())).not.toContain('withdrawn replacement');
    } finally {
      release.resolve();
      await close();
    }
  },
);

it('recovers the replacement receipt without a removable copy after lost acknowledgement', async () => {
  const { runtime, first, second, close } = await open();
  try {
    const active = await runtime.submitPrompt('active');
    await first;
    const commit = runtime.lane.commit.bind(runtime.lane);
    let id = '';
    vi.spyOn(runtime.lane, 'commit').mockImplementationOnce(async (...args) => {
      id = (await runtime.readLifecycle()).queue[0]!.id;
      await commit(...args);
      throw new Error('ack lost');
    });
    const replacement = await runtime.submitUserPrompt('only replacement');
    const request = await second;
    expect(id).not.toBe('');
    expect(await runtime.removeQueued(id)).toBe('already_consumed');
    expect(await runtime.readLifecycle()).toMatchObject({ paused: false, queue: [] });
    request.answer();
    await Promise.all([active.settled, replacement.settled]);
    expect(JSON.stringify(await runtime.readEntries()).match(/only replacement/g)).toHaveLength(1);
  } finally {
    await close();
  }
});

it('expires run-bound inputs on failure and rechecks queued questions on explicit continue', async () => {
  const { runtime, first, second, live, close, submitSteer, release } = await openAtResult();
  const unregister = runtime.registerInputAuthority!('network', () => true);
  try {
    const active = await runtime.submitPrompt('fails', undefined, undefined, undefined, steeringOperator);
    const request = await first;
    const expectedRunId = (await live())!.runId!;
    request.fail();
    const targeted = await submitSteer('stale steer', expectedRunId);
    const question = await runtime.submitInternalMessage('private question', 'steer', 'peer', 'network:allowed');
    release();
    await expect(active.settled).rejects.toThrow('model_error');
    expect(await targeted.status(BACKGROUND_CONTEXT)).toMatchObject({ status: 'unanswered', reason: 'target_ended' });
    expect(await live()).toBeUndefined();
    unregister();
    const next = await runtime.lane.submit({ type: 'continue' }, BACKGROUND_CONTEXT);
    const successor = await second;
    expect((await live())?.runId).not.toBe(expectedRunId);
    await expect(question.settled).rejects.toThrow('revoked');
    successor.answer();
    expect(await next.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'done' });
    expect(JSON.stringify(await runtime.readEntries())).not.toMatch(/stale steer|private question/);
  } finally {
    unregister();
    release();
    await close();
  }
});

it('migrates only proven v3 operation keys', () => {
  for (const inputs of [[], [0], [-1], [1.25], ['undefined'], [42]]) {
    const restored = LiveDoc.definition.migrate!({ run: { taskId: 9, inputs, turns: 0 } }, 3);
    expect(restored.run?.runId).toBe(inputs[0] === 42 ? '42' : undefined);
  }
});

it('keeps a delayed targeted steer out of a successor even if the first check passed', async () => {
  const { runtime, scope, first, second, live, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  try {
    const active = await runtime.submitPrompt('first', undefined, undefined, undefined, steeringOperator);
    const stream = await first;
    const id = (await live())!.runId!;
    const next = await runtime.submitInternalMessage('successor', 'followUp', 'next');
    const submit = scope.submitInput;
    vi.spyOn(scope, 'submitInput').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;
      return submit(...args);
    });
    const delayed = runtime.steer('for the first only', undefined, id, steeringOperator);
    await entered.promise;
    stream.answer();
    const successor = await second;
    release.resolve();
    await expect(delayed).rejects.toThrow('target_ended');
    expect((await live())?.runId).not.toBe(id);
    expect(successor.signal?.aborted).toBe(false);
    successor.answer();
    await Promise.all([active.settled, next.settled]);
    expect(JSON.stringify(await runtime.readEntries())).not.toContain('for the first only');
  } finally {
    release.resolve();
    await close();
  }
});

it('expires targeted steers at FINAL without dropping a session question behind them', async () => {
  const { runtime, first, second, live, close, submitSteer, release } = await openAtResult();
  const remove = runtime.registerInputAuthority!('network', (proof) => proof === 'allowed');
  try {
    const active = await runtime.submitPrompt('first', undefined, undefined, undefined, steeringOperator);
    const stream = await first;
    const expectedRunId = (await live())!.runId!;
    stream.answer();
    const steer = await submitSteer('run-specific', expectedRunId);
    const question = await runtime.submitInternalMessage('valid question', 'steer', 'valid', 'network:allowed');
    expect(question.heldAtAdmission).toBe('queued');
    release();
    const successor = await second;
    expect(await steer.wait(BACKGROUND_CONTEXT)).toMatchObject({ status: 'unanswered', reason: 'target_ended' });
    expect((await live())?.inputs).toHaveLength(1);
    successor.answer();
    await Promise.all([active.settled, question.settled]);
    const journal = JSON.stringify(await runtime.readEntries());
    expect(journal).toContain('valid question');
    expect(journal).not.toContain('run-specific');
  } finally {
    remove();
    release();
    await close();
  }
});

it.each(['lock', 'switch'] as const)('advances past revoked questions after %s release', async (route) => {
  const { runtime, first, live, close } = await open();
  let revoked = false;
  const remove = runtime.registerInputAuthority!('team', (proof) => !revoked || proof === 'second');
  try {
    if (route === 'lock') await runtime.setAgentLock(true);
    else runtime.reserveSettingsSwitch!('bad').release(false);
    const one = await runtime.submitInternalMessage('revoked question', 'steer', 'one', 'team:first');
    const two = await runtime.submitInternalMessage('allowed question', 'steer', 'two', 'team:second');
    expect(one.heldAtAdmission).toBe(route === 'lock' ? 'locked' : 'switch_failed');
    expect(two.heldAtAdmission).toBe(one.heldAtAdmission);
    expect(await live()).toBeUndefined();
    revoked = true;
    if (route === 'lock') await runtime.setAgentLock(false);
    else runtime.reserveSettingsSwitch!('retry').release(true);
    await expect(one.settled).rejects.toThrow('revoked');
    const stream = await first;
    stream.answer();
    await two.settled;
    await expect(runtime.submitInternalMessage('revoked question', 'steer', 'one', 'team:first')).rejects.toThrow(
      'revoked',
    );
    const journal = JSON.stringify(await runtime.readEntries());
    expect(journal).toContain('allowed question');
    expect(journal).not.toContain('revoked question');
  } finally {
    remove();
    await close();
  }
});

it('retains the consuming run when a queued input settles before its placement event is read', async () => {
  const { runtime, scope, first, second, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  const placed: Record<string, unknown>[] = [];
  runtime.onPresentationFrame((frame) => {
    const entry = frame.entry as Record<string, unknown> | undefined;
    if (frame.type === 'entry_appended' && entry?.submissionId) placed.push(entry);
  });
  const storage = scope.storage.storage;
  const read = storage.submission.bind(storage);
  try {
    const active = await runtime.submitPrompt('first');
    const original = await first;
    const follow = await runtime.submitInternalMessage('next', 'followUp', 'late:successor');
    const receipt = await storage.submissionByRequest(runtime.lane.id, 'late:successor', BACKGROUND_CONTEXT);
    expect(receipt?.status).toBe('queued');
    let delayed = false;
    vi.spyOn(storage, 'submission').mockImplementation(async (id, context) => {
      const status = await read(id, context);
      if (delayed || id !== receipt!.id || status?.status !== 'placed') return status;
      delayed = true;
      entered.resolve();
      await release.promise;
      return read(id, context);
    });
    original.answer();
    await entered.promise;
    const next = await second;
    const successor = (await runtime.readLifecycle()).operation!.id;
    next.answer();
    await vi.waitFor(async () => expect((await read(receipt!.id, BACKGROUND_CONTEXT))?.status).toBe('done'));
    release.resolve();
    await Promise.all([active.settled, follow.settled]);
    expect(placed).toEqual([expect.objectContaining({ submissionId: String(receipt!.id), turnId: successor })]);
  } finally {
    release.resolve();
    await close();
  }
});
it('rejects a delayed Stop when FINAL starts a successor before the marking transaction', async () => {
  const { runtime, scope, first, second, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  const abort = scope.conversation.abortRun.bind(scope.conversation);
  const barrier = vi.spyOn(scope.conversation, 'abortRun').mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    return abort(...args);
  });
  try {
    const active = await runtime.submitPrompt('first');
    const original = await first;
    const id = (await runtime.readLifecycle()).operation!.id;
    // Internal follow-ups are not moved to the paused operator queue by Stop.
    const follow = await runtime.submitInternalMessage('next', 'followUp', 'test:successor');
    const stopping = runtime.abort(id);
    await entered.promise;
    expect((await scope.readRecord()).abortOperationId).toBeUndefined();
    original.answer();
    const next = await second;
    const successor = (await runtime.readLifecycle()).operation!.id;
    expect(successor).not.toBe(id);
    expect(next.signal?.aborted).toBe(false);
    release.resolve();
    await stopping;
    expect(next.signal?.aborted).toBe(false);
    expect((await scope.readRecord()).abortOperationId).toBeUndefined();
    next.answer();
    await Promise.all([active.settled, follow.settled]);
  } finally {
    release.resolve();
    barrier.mockRestore();
    await close();
  }
});

it('preserves operation identity while a selected afterRun holds an answered run', async () => {
  const { runtime, scope, first, live, close } = await open();
  const entered = deferred<void>();
  const release = deferred<void>();
  try {
    const extension = scope.registry.snapshot().extension(scope.extensionName)!;
    scope.registry.install({
      ...extension,
      hooks: [
        ...(extension.hooks ?? []),
        hook(GenerationTask, {
          async afterRun() {
            entered.resolve();
            await release.promise;
            return { tasks: [] };
          },
        }),
      ],
    });
    const active = await runtime.submitPrompt('first', undefined, undefined, undefined, steeringOperator);
    const request = await first;
    const original = await live();
    expect(original?.inputs).toHaveLength(1);
    request.answer();
    await entered.promise;
    const held = await live();
    expect(held?.taskId).toBe(original?.taskId);
    expect(held?.inputs).toEqual([]);
    expect(original?.runId).toBeTruthy();
    expect((await runtime.readLifecycle()).operation?.id).toBe(original!.runId);
    await expect(runtime.steer('late', undefined, original!.runId, steeringOperator)).rejects.toThrow('target_ended');
    release.resolve();
    await active.settled;
  } finally {
    release.resolve();
    await close();
  }
});

const baseline = process.env.PO_LOOP_BASELINE === '1';

it('signals only the selected run before Stop returns to the caller', { repeats: baseline ? 104 : 0 }, async () => {
  const { runtime, scope, first, close } = await open();
  try {
    const active = await runtime.submitPrompt('stop first');
    const request = await first;
    const id = (await runtime.readLifecycle()).operation!.id;
    let notifiedAt = 0;
    let signalledAt = 0;
    const abort = scope.conversation.abortRun.bind(scope.conversation);
    vi.spyOn(scope.conversation, 'abortRun').mockImplementationOnce((...args) => {
      // Before the transaction that writes both the host record and scheduler marks.
      notifiedAt = performance.now();
      return abort(...args);
    });
    request.signal?.addEventListener(
      'abort',
      () => {
        signalledAt = performance.now();
      },
      { once: true },
    );
    const start = performance.now();
    await runtime.abort(id);
    const end = performance.now();
    expect(notifiedAt).toBeGreaterThanOrEqual(start);
    expect(signalledAt).toBeGreaterThanOrEqual(notifiedAt);
    expect(signalledAt).toBeLessThanOrEqual(end);
    await active.settled;
    if (baseline) console.info('LOOP_STOP', notifiedAt - start, signalledAt - start, end - start);
  } finally {
    await close();
  }
});

it('ignores Stop for a finished run when FINAL already started a successor', async () => {
  const { runtime, first, second, close } = await open();
  try {
    const original = await runtime.submitPrompt('first');
    const request = await first;
    const id = (await runtime.readLifecycle()).operation!.id;
    const follow = await runtime.submitInternalMessage('next', 'followUp', 'test:final-first');
    request.answer();
    const next = await second;
    expect((await runtime.readLifecycle()).operation?.id).not.toBe(id);
    await runtime.abort(id);
    expect(next.signal?.aborted).toBe(false);
    next.answer();
    await Promise.all([original.settled, follow.settled]);
  } finally {
    await close();
  }
});

it.each(['human', 'steer', 'reset', 'stop'])('lets %s preempt continuation despite queued peers', async (kind) => {
  const { runtime, scope, first, second, live, close } = await open();
  try {
    const extension = scope.registry.snapshot().extension(scope.extensionName)!;
    scope.registry.install({
      ...extension,
      hooks: [
        ...(extension.hooks ?? []),
        hook(GenerationTask, {
          onYield: () => ({ kind: 'continue', continue: 'should not continue' }),
        }),
      ],
    });
    const original = await runtime.submitPrompt('first');
    const request = await first;
    const run = await live();
    const peer = await runtime.submitInternalMessage('peer', 'followUp', 'peer', undefined, { peerQueued: true });
    void peer.settled.catch(() => undefined);
    if (kind === 'stop') {
      await runtime.abort(run!.runId);
      expect(request.signal?.aborted).toBe(true);
    } else {
      if (kind === 'human') await runtime.followUp('human input');
      if (kind === 'steer')
        await runtime.submitInternalMessage('urgent', 'steer', 'urgent', undefined, { peerQueued: true });
      if (kind === 'reset')
        await runtime.lane.submit({ type: 'write', entry: { kind: 'reset', head: 'self' } }, BACKGROUND_CONTEXT);
      request.answer();
      await second;
      expect((await live())?.runId).not.toBe(run?.runId);
      await runtime.abort((await live())!.runId);
    }
    await original.settled;
    expect(JSON.stringify(await runtime.readEntries())).not.toContain('should not continue');
  } finally {
    await close();
  }
});

it.each(['network', 'child'])(
  'defers ten %s peer inputs once, then places them without displacing either continuation',
  async (source) => {
    const { runtime, scope, first, second, third, live, close } = await open();
    try {
      const extension = scope.registry.snapshot().extension(scope.extensionName)!;
      let remaining = 2;
      scope.registry.install({
        ...extension,
        hooks: [
          ...(extension.hooks ?? []),
          hook(GenerationTask, {
            onYield: () => (remaining-- > 0 ? { kind: 'continue', continue: 'keep working' } : undefined),
          }),
        ],
      });
      const original = await runtime.submitPrompt('first');
      const request = await first;
      const before = await live();
      const peers = [];
      const child = childRuntimeMethods(runtime, 'child');
      for (let i = 0; i < 10; i++)
        if (source === 'child') await child.followUp!('peer input ' + i, { peerQueued: true });
        else
          peers.push(
            await runtime.submitInternalMessage('peer input ' + i, 'followUp', 'peer:' + i, undefined, {
              peerQueued: true,
            }),
          );
      request.answer();
      const next = await second;
      expect((await live())?.inputs).toEqual(before?.inputs);
      expect(JSON.stringify(await runtime.readEntries())).not.toContain('peer input');
      next.answer();
      const final = await third;
      expect((await live())?.runId).toBe(before?.runId);
      expect((await live())?.inputs).toHaveLength(11);
      final.answer();
      await Promise.all([original, ...peers].map((input) => input.settled));
    } finally {
      await close();
    }
  },
);

it('keeps the logical operation across a continuation with a new task', async () => {
  const { runtime, scope, first, second, live, close } = await open();
  try {
    const extension = scope.registry.snapshot().extension(scope.extensionName)!;
    scope.registry.install({
      ...extension,
      hooks: [
        ...(extension.hooks ?? []),
        hook(GenerationTask, {
          onYield: () => ({ kind: 'continue', continue: 'one more turn' }),
        }),
      ],
    });
    const original = await runtime.submitPrompt('first');
    const request = await first;
    const id = (await runtime.readLifecycle()).operation!.id;
    const before = await live();
    request.answer();
    const next = await second;
    const after = await live();
    expect(after?.taskId).not.toBe(before?.taskId);
    expect(after?.inputs).toEqual(before?.inputs);
    expect((await runtime.readLifecycle()).operation?.id).toBe(id);
    await runtime.abort(id);
    expect(next.signal?.aborted).toBe(true);
    await original.settled;
  } finally {
    await close();
  }
});

it.each(['busy', 'switch', 'stop', 'missing checker'] as const)(
  'rechecks a peer grant at placement: %s',
  async (route) => {
    const { runtime, first, live, close } = await open();
    let allowed = true;
    const remove = runtime.registerInputAuthority!('network', (proof) => allowed && proof === 'grant');
    try {
      const switching = route === 'switch' || route === 'missing checker';
      const gate = switching ? runtime.reserveSettingsSwitch!('test') : undefined;
      const active = switching ? undefined : await runtime.submitPrompt('initial');
      const stream = switching ? undefined : await first;
      const input = await runtime.submitInternalMessage('private question', 'steer', 'tracked', 'network:grant');
      const receipt = () =>
        runtime.harness.commit((tx) => tx.submissionByRequest(runtime.lane.id, 'tracked'), BACKGROUND_CONTEXT);
      const queued = await receipt();
      expect(queued?.status).toBe('queued');
      if (route === 'stop') {
        await runtime.abort((await live())!.runId);
        await runtime.recover();
        expect(await runtime.readLifecycle()).toMatchObject({ holdReason: 'stopped', heldMessageCount: 1 });
        expect(await receipt()).toEqual(queued);
      }
      if (route === 'missing checker') remove();
      else allowed = false;
      if (route === 'stop') await runtime.resumeQueue();
      else if (gate) {
        gate.release(false);
        runtime.reserveSettingsSwitch!('retry').release(true);
      } else stream!.answer();
      await expect(input.settled).rejects.toThrow('revoked');
      await active?.settled;
      expect(await receipt()).toMatchObject({ id: queued!.id, status: 'unanswered', reason: 'revoked' });
      expect(await live()).toBeUndefined();
      expect(JSON.stringify(await runtime.readEntries())).not.toContain('private question');
      expect(JSON.stringify(await runtime.lane.context(BACKGROUND_CONTEXT))).not.toContain('private question');
    } finally {
      remove();
      await close();
    }
  },
);

it('holds a repeated peer ask across a failed switch and places one input after release', async () => {
  const { runtime, first, live, close } = await open();
  try {
    const gate = runtime.reserveSettingsSwitch!('switch');
    const requestId = 'ask:parent:1';
    const receipt = () =>
      runtime.harness.commit((tx) => tx.submissionByRequest(runtime.lane.id, requestId), BACKGROUND_CONTEXT);
    const item = {
      role: 'custom' as const,
      customType: 'intercom_message',
      content: 'Which database?',
      display: true,
      timestamp: 1,
    };
    const a = await runtime.submitInternalMessage(item, 'steer', requestId);
    await a.admitted;
    gate.release(false);
    const b = await runtime.submitInternalMessage(item, 'steer', requestId);
    await b.admitted;
    const queued = await receipt();
    expect(queued?.status).toBe('queued');
    expect(await runtime.readLifecycle()).toMatchObject({ holdReason: 'switch_failed', heldMessageCount: 1 });
    expect(await live()).toBeUndefined();
    runtime.reserveSettingsSwitch!('retry').release(true);
    const request = await first;
    expect((await live())?.inputs).toEqual([queued!.id]);
    expect((await receipt())?.status).toBe('placed');
    request.answer();
    await Promise.all([a.settled, b.settled]);
    expect((await receipt())?.status).toBe('done');
  } finally {
    await close();
  }
});
