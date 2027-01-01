import type { PoBackgroundWorkSnapshot } from '@agimon-ai/po-core/backgroundWork';
import type { PoHeadlessToolCompletionResult } from '@agimon-ai/po-core/headless';
import { createModelTierService } from '@agimon-ai/po-core/modelTiers';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { buildIdleCheckRequest, createIdleCheck, parseIdleCheckResult } from '../../../src/services/idleCheck';
import type { IdleCheckOptions } from '../../../src/services/idleCheck/type';

const idle = { phase: 'idle', awaitingInput: false, idleEpoch: 'settled-run' } as const;
const asks: PoHeadlessToolCompletionResult = {
  toolCalls: [{ id: '1', name: 'needs_user_input', arguments: { summary: 'Pick the database: Postgres or SQLite?' } }],
  usage: { totalTokens: 10 },
};
const questions = [
  {
    question: 'Which database?',
    header: 'Database',
    options: ['Postgres', 'SQLite'].map((label) => ({ label, description: label })),
  },
];
const asksWithQuestions = {
  ...asks,
  toolCalls: [
    { id: '1', name: 'needs_user_input', arguments: { summary: 'Pick the database: Postgres or SQLite?', questions } },
  ],
};
const finished: PoHeadlessToolCompletionResult = {
  toolCalls: [{ id: '1', name: 'session_finished', arguments: {} }],
  usage: { totalTokens: 10 },
};

const waiting = {
  id: 'a1',
  type: 'message',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Which database?' }] },
};
const outcome = (state: string) => ({
  id: 'o1',
  type: 'message',
  message: { role: 'custom', customType: 'feedback-outcome', details: { feedbackId: 'f1', state } },
});
const chat = (count: number, prefix = 'm') =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}${index}`,
    type: 'message',
    message: { role: index % 2 ? 'assistant' : 'user', content: [] },
  }));

function fixture(
  overrides: Partial<IdleCheckOptions> = {},
  result: () => Promise<PoHeadlessToolCompletionResult> = async () => asks,
  entries: Record<string, unknown>[] = [waiting, ...chat(9)],
  available: readonly string[] = ['pick/fast'],
  journal?: { data?: unknown },
) {
  const notify = vi.fn(async (_request: unknown) => {});
  const complete = vi.fn((_reference: string, _request: unknown) => result());
  const readiness = { ready: true };
  const activity = { isIdle: true, hasPendingMessages: false };
  let background: PoBackgroundWorkSnapshot = { items: [], errors: [] };
  const holdChanged = vi.fn();
  const check = createIdleCheck({
    invocation: { runExit: Effect.runPromiseExit },
    execution: {
      sessionId: 's1',
      model: { provider: 'test', id: 'model' },
      toolCompletion: { complete },
      textCompletion: { available: (reference: string) => available.includes(reference) } as never,
      client: { notify } as never,
      session: {
        ...(journal && {
          customSnapshot: async () => ({ available: true, entry: journal }),
          appendCustomEntry: async (_type: string, data: unknown) => {
            journal.data = data;
          },
        }),
        get admissionReady() {
          return readiness.ready;
        },
        activity: async () => activity,
        entriesNewestFirst: async function* () {
          yield* entries;
        },
      } as never,
    },
    enabled: () => true,
    eligible: () => true,
    backgroundWork: () => background,
    holdChanged,
    pollMs: 5,
    settleMs: () => 0,
    onError: vi.fn(),
    ...overrides,
  });
  return {
    check,
    readiness,
    notify,
    complete,
    activity,
    entries,
    holdChanged,
    setBackground: (snapshot: PoBackgroundWorkSnapshot) => {
      background = snapshot;
    },
  };
}

describe('idle check', () => {
  it('defers without holding until admission recovers and cancels on resume', async () => {
    const onError = vi.fn();
    const { check, readiness, complete } = fixture({ onError });
    readiness.ready = false;
    check.settled();
    check.attention(idle);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(check.listActiveWork()).toEqual([]);
    expect(complete).not.toHaveBeenCalled();
    check.started();
    await check.idle();
    check.settled();
    check.attention(idle);
    await new Promise((resolve) => setTimeout(resolve, 20));
    readiness.ready = true;
    await check.idle();
    expect(complete).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits for the hub to show idle without holding, then sends one attention notice', async () => {
    const { check, notify, complete } = fixture();

    check.settled();
    expect(check.listActiveWork()).toEqual([]);
    expect(complete).not.toHaveBeenCalled();

    check.attention({ phase: 'idle', awaitingInput: false });
    await check.idle();
    expect(complete).not.toHaveBeenCalled();
    check.attention(idle);
    check.attention(idle);
    await check.idle();

    expect(complete).toHaveBeenCalledTimes(1);
    expect(complete.mock.calls[0]![0]).toBe('test/model');
    expect(complete.mock.calls[0]![1]).toMatchObject({ maxTokens: 512, thinkingLevel: undefined });
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0]![0]).toMatchObject({
      title: 'Po needs your input',
      body: 'Pick the database: Postgres or SQLite?',
      attention: true,
      ref: { kind: 'idle-feedback', id: idle.idleEpoch },
    });
    expect(check.listActiveWork()).toEqual([]);
  });

  it('judges the last agent message and passes the rest as context', async () => {
    const signal = new AbortController().signal;
    const request = await buildIdleCheckRequest([outcome('declined'), waiting, ...chat(2)], signal, 'off');
    const input = JSON.parse(request.input as string) as { lastAgentMessage: string; context: string };
    expect(JSON.parse(input.lastAgentMessage)).toEqual(waiting);
    expect(JSON.parse(input.context).map((entry: { id: string }) => entry.id)).toEqual(['m1', 'm0', 'o1']);
    expect(
      JSON.parse((await buildIdleCheckRequest([outcome('declined')], signal, 'off')).input as string),
    ).toMatchObject({ lastAgentMessage: null });
  });

  it('only offers structured questions when the provider supplies a schema', async () => {
    const entries = () => [{ type: 'message' }];
    const signal = new AbortController().signal;
    const questionsSchema = { type: 'array', minItems: 1, maxItems: 4 };
    const plain = await buildIdleCheckRequest(entries(), signal, 'off');
    const structured = await buildIdleCheckRequest(entries(), signal, 'off', questionsSchema);
    expect(plain.tools.find(({ name }) => name === 'needs_user_input')?.parameters).toMatchObject({
      properties: { summary: expect.anything() },
    });
    expect(plain.tools.find(({ name }) => name === 'needs_user_input')?.parameters).not.toHaveProperty(
      'properties.questions',
    );
    expect(structured.tools.find(({ name }) => name === 'needs_user_input')?.parameters).toMatchObject({
      properties: { questions: questionsSchema },
    });
    expect(structured.maxTokens).toBe(2048);
  });

  it('saves one card before sending the only notice', async () => {
    const provider = {
      questionsSchema: {},
      save: vi.fn(async () => ({ id: 'card' })),
      withdraw: vi.fn(async () => {}),
    };
    const { check, notify } = fixture({ feedback: () => provider }, async () => asksWithQuestions);
    notify.mockImplementation(async () => {
      expect(check.listActiveWork()).toHaveLength(1);
    });
    check.settled();
    check.attention(idle);
    await check.idle();
    expect(provider.save).toHaveBeenCalledExactlyOnceWith({
      requestId: 'idle-a1',
      questions,
      expiresInMinutes: 1440,
    });
    expect(provider.save.mock.invocationCallOrder[0]).toBeLessThan(notify.mock.invocationCallOrder[0]!);
    expect(notify).toHaveBeenCalledOnce();
    check.settled();
    check.attention(idle);
    expect(provider.save).toHaveBeenCalledOnce();
    expect(provider.withdraw).not.toHaveBeenCalled();
  });

  it('sends no second notice when a pending card already holds the session', async () => {
    const provider = { questionsSchema: {}, save: vi.fn(async () => undefined), withdraw: vi.fn(async () => {}) };
    const { check, notify } = fixture({ feedback: () => provider }, async () => asksWithQuestions);
    check.settled();
    check.attention(idle);
    await check.idle();
    expect(provider.save).toHaveBeenCalledOnce();
    expect(notify).not.toHaveBeenCalled();
    expect(provider.withdraw).not.toHaveBeenCalled();
  });
  it('calls the model again only after ten new conversation messages, tool results excluded', async () => {
    const { check, complete, entries } = fixture();
    const settle = async () => {
      check.started();
      check.settled();
      check.attention(idle);
      await check.idle();
    };
    await settle();
    // "Not yet" and the agent's reply: far too little to ask again.
    entries.unshift({ ...waiting, id: 'reply' }, outcome('answered'));
    await settle();
    entries.unshift({ id: 't1', type: 'message', message: { role: 'toolResult', content: [] } }, ...chat(7, 'n'));
    await settle();
    expect(complete).toHaveBeenCalledOnce();
    entries.unshift(...chat(1, 'last'));
    await settle();
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('waits out the settle delay without holding, and a new run meanwhile skips the model', async () => {
    const { check, complete } = fixture({ settleMs: () => 50 });
    check.settled();
    check.attention(idle);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(check.listActiveWork()).toEqual([]);
    check.started();
    await check.idle();
    expect(complete).not.toHaveBeenCalled();
  });

  it.each(['at settle', 'during inference'] as const)(
    'suppresses inferred feedback when approval appears %s',
    async (when) => {
      let active = false;
      const provider = {
        questionsSchema: {},
        save: vi.fn(async () => ({ id: 'card' })),
        withdraw: vi.fn(async () => {}),
      };
      const { check, notify, complete } = fixture(
        { approvalActive: async () => active, feedback: () => provider },
        async () => {
          active = true;
          return asksWithQuestions;
        },
      );
      check.settled();
      active = when === 'at settle';
      check.attention(idle);
      await check.idle();
      expect(complete).toHaveBeenCalledTimes(when === 'at settle' ? 0 : 1);
      expect(provider.save).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
      expect(check.listActiveWork()).toHaveLength(0);
    },
  );

  it.each(['a new start', 'an approval'] as const)(
    'withdraws a card saved after %s without sending a stale notice',
    async (event) => {
      let active = false;
      let finishSave!: (card: { id: string }) => void;
      const pending = new Promise<{ id: string }>((resolve) => {
        finishSave = resolve;
      });
      const provider = { questionsSchema: {}, save: vi.fn(() => pending), withdraw: vi.fn(async () => {}) };
      const { check, notify } = fixture(
        { feedback: () => provider, approvalActive: async () => active },
        async () => asksWithQuestions,
      );
      check.settled();
      check.attention(idle);
      await vi.waitFor(() => expect(provider.save).toHaveBeenCalledOnce());
      if (event === 'a new start') check.started();
      else active = true;
      finishSave({ id: 'stale' });
      await check.idle();
      expect(provider.withdraw).toHaveBeenCalledExactlyOnceWith('stale');
      expect(notify).not.toHaveBeenCalled();
    },
  );

  it('keeps the summary notice if the provider rejects the questions or is removed', async () => {
    const save = vi.fn(async () => {
      throw new Error('Invalid feedback questions.');
    });
    const provider = { questionsSchema: {}, save, withdraw: vi.fn(async () => {}) };
    let current: typeof provider | undefined = provider;
    const failed = fixture({ feedback: () => current }, async () => asksWithQuestions);
    failed.check.settled();
    failed.check.attention(idle);
    await failed.check.idle();
    expect(save).toHaveBeenCalledOnce();
    expect(failed.notify).toHaveBeenCalledOnce();

    const removed = fixture({ feedback: () => current }, async () => {
      current = undefined;
      return asksWithQuestions;
    });
    removed.check.settled();
    removed.check.attention(idle);
    await removed.check.idle();
    expect(save).toHaveBeenCalledOnce();
    expect(removed.notify).toHaveBeenCalledOnce();
  });

  it('does not notify if work starts while a card save is failing', async () => {
    let failSave!: (error: Error) => void;
    const pending = new Promise<{ id: string }>((_resolve, reject) => {
      failSave = reject;
    });
    const provider = { questionsSchema: {}, save: vi.fn(() => pending), withdraw: vi.fn(async () => {}) };
    const { check, notify, setBackground } = fixture({ feedback: () => provider }, async () => asksWithQuestions);
    check.settled();
    check.attention(idle);
    await vi.waitFor(() => expect(provider.save).toHaveBeenCalledOnce());
    setBackground({ items: [{ provider: 'po-runner', id: 'r', sessionId: 's1', status: 'running' }], errors: [] });
    failSave(new Error('Storage unavailable.'));
    await check.idle();
    expect(notify).not.toHaveBeenCalled();
    expect(check.listActiveWork()).toEqual([]);
  });

  it('uses the configured model when the host can serve it, else the session model', async () => {
    const chosen = fixture({ model: () => 'pick/fast', thinking: () => 'medium' });
    chosen.check.settled();
    chosen.check.attention(idle);
    await chosen.check.idle();
    expect(chosen.complete).toHaveBeenCalledExactlyOnceWith(
      'pick/fast',
      expect.objectContaining({ thinkingLevel: 'medium', maxTokens: 4_096 }),
    );

    const missing = fixture({ model: () => 'gone/model' });
    missing.check.settled();
    missing.check.attention(idle);
    await missing.check.idle();
    expect(missing.complete).toHaveBeenCalledOnce();
    expect(missing.complete.mock.calls[0]![0]).toBe('test/model');
  });

  it('uses the fast tier chain when unset and modelTiers is available', async () => {
    const tiers = createModelTierService({
      readTiers: async () => ({
        fast: { models: ['tier/fast'], thinking: 'low' },
        standard: { models: ['tier/standard'], thinking: 'medium' },
      }),
      sessionModel: () => ({ model: 'test/model' }),
    });
    const fast = fixture({ modelTiers: () => tiers }, undefined, undefined, ['tier/fast', 'tier/standard']);
    fast.check.settled();
    fast.check.attention(idle);
    await fast.check.idle();
    expect(fast.complete).toHaveBeenCalledExactlyOnceWith(
      'tier/fast',
      expect.objectContaining({ thinkingLevel: 'low' }),
    );

    const higher = fixture({ modelTiers: () => tiers }, undefined, undefined, ['tier/standard']);
    higher.check.settled();
    higher.check.attention(idle);
    await higher.check.idle();
    expect(higher.complete).toHaveBeenCalledExactlyOnceWith(
      'tier/standard',
      expect.objectContaining({ thinkingLevel: 'medium' }),
    );

    const sessionFallback = fixture({ modelTiers: () => tiers }, undefined, undefined, ['test/model']);
    sessionFallback.check.settled();
    sessionFallback.check.attention(idle);
    await sessionFallback.check.idle();
    expect(sessionFallback.complete).toHaveBeenCalledExactlyOnceWith('test/model', expect.anything());
  });

  it('resolves a configured tier value and lets explicit thinking win over tier thinking', async () => {
    const tiers = createModelTierService({
      readTiers: async () => ({
        fast: { models: ['tier/fast'], thinking: 'low' },
        standard: { models: ['tier/standard'], thinking: 'medium' },
        strong: { models: ['tier/strong'], thinking: 'high' },
      }),
      sessionModel: () => ({ model: 'test/model' }),
    });
    const tierOnly = fixture({ model: () => 'standard', modelTiers: () => tiers }, undefined, undefined, [
      'tier/fast',
      'tier/standard',
      'tier/strong',
    ]);
    tierOnly.check.settled();
    tierOnly.check.attention(idle);
    await tierOnly.check.idle();
    expect(tierOnly.complete).toHaveBeenCalledExactlyOnceWith(
      'tier/standard',
      expect.objectContaining({ thinkingLevel: 'medium' }),
    );

    const override = fixture(
      { model: () => 'strong', thinking: () => 'off', modelTiers: () => tiers },
      undefined,
      undefined,
      ['tier/fast', 'tier/standard', 'tier/strong'],
    );
    override.check.settled();
    override.check.attention(idle);
    await override.check.idle();
    expect(override.complete).toHaveBeenCalledExactlyOnceWith(
      'tier/strong',
      expect.objectContaining({ thinkingLevel: 'off' }),
    );
  });

  it('tries a custom model first as own pin and falls back to the fast tier chain', async () => {
    const tiers = createModelTierService({
      readTiers: async () => ({
        fast: { models: ['tier/fast'], thinking: 'low' },
      }),
      sessionModel: () => ({ model: 'test/model' }),
    });
    let failFirst = true;
    const pinned = fixture(
      { model: () => 'pick/fast', modelTiers: () => tiers },
      async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error('insufficient credits');
        }
        return asks;
      },
      undefined,
      ['pick/fast', 'tier/fast'],
    );
    pinned.check.settled();
    pinned.check.attention(idle);
    await pinned.check.idle();
    expect(pinned.complete.mock.calls.map((call) => call[0])).toEqual(['pick/fast', 'tier/fast']);

    const unavailable = fixture({ model: () => 'gone/model', modelTiers: () => tiers }, undefined, undefined, [
      'tier/fast',
    ]);
    unavailable.check.settled();
    unavailable.check.attention(idle);
    await unavailable.check.idle();
    expect(unavailable.complete).toHaveBeenCalledExactlyOnceWith(
      'tier/fast',
      expect.objectContaining({ thinkingLevel: 'low' }),
    );
  });

  it('falls back to session model when a tier is configured without a tiers service', async () => {
    const withoutTiers = fixture({ model: () => 'standard' });
    withoutTiers.check.settled();
    withoutTiers.check.attention(idle);
    await withoutTiers.check.idle();
    expect(withoutTiers.complete).toHaveBeenCalledExactlyOnceWith('test/model', expect.anything());
  });
  it('releases without a notice when the session finished, failed or was disabled', async () => {
    const done = fixture({}, async () => finished);
    done.check.settled();
    done.check.attention(idle);
    await done.check.idle();
    expect(done.notify).not.toHaveBeenCalled();
    expect(done.check.listActiveWork()).toEqual([]);

    const onError = vi.fn();
    const broken = fixture({ onError }, async () => {
      throw new Error('provider down');
    });
    broken.check.settled();
    broken.check.attention(idle);
    await broken.check.idle();
    expect(broken.complete).toHaveBeenCalledOnce();
    expect(broken.notify).not.toHaveBeenCalled();
    expect(broken.check.listActiveWork()).toEqual([]);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'provider down' }));

    const off = fixture({ enabled: () => false });
    off.check.settled();
    expect(off.check.listActiveWork()).toEqual([]);
    const child = fixture({ eligible: () => false });
    child.check.settled();
    expect(child.check.listActiveWork()).toEqual([]);
  });

  it('ignores turn-phase events and drops the pending check when a new run starts', async () => {
    const { check, complete } = fixture();
    check.settled();
    check.attention({ phase: 'turn', awaitingInput: false });
    expect(complete).not.toHaveBeenCalled();

    check.started();
    expect(check.listActiveWork()).toEqual([]);
    check.attention(idle);
    expect(complete).not.toHaveBeenCalled();
  });

  it('discards a verdict that arrives after a new run started, without reporting it', async () => {
    let answer!: (result: PoHeadlessToolCompletionResult) => void;
    const onError = vi.fn();
    const { check, notify } = fixture({ onError }, () => new Promise((resolve) => (answer = resolve)));
    check.settled();
    check.attention(idle);
    await vi.waitFor(() => expect(answer).toBeDefined());

    check.started();
    answer(asks);
    await check.idle();
    expect(notify).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('waits for other holding work but not for its own hold', async () => {
    const { check, complete, setBackground } = fixture();
    setBackground({
      items: [
        { provider: 'po-idle-check', id: 'own', sessionId: 's1' },
        { provider: 'po-task', id: 'delegation', sessionId: 's1' },
      ],
      errors: [],
    });
    check.settled();
    check.attention(idle);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(complete).not.toHaveBeenCalled();

    setBackground({ items: [{ provider: 'po-idle-check', id: 'own', sessionId: 's1' }], errors: [] });
    await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1));
  });

  it('skips the model when the session is busy again', async () => {
    const { check, complete, activity } = fixture();
    activity.hasPendingMessages = true;
    check.settled();
    check.attention(idle);
    await check.idle();
    expect(complete).not.toHaveBeenCalled();
  });

  it('checks once per run, however often the run settles', async () => {
    const { check, complete, notify } = fixture();
    check.settled();
    check.attention(idle);
    await check.idle();
    check.settled();
    check.attention(idle);
    await check.idle();
    expect(complete).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('leaves a real question or approval to its own notice', async () => {
    const { check, complete } = fixture();
    check.settled();
    check.attention({ ...idle, awaitingInput: true });
    expect(check.listActiveWork()).toEqual([]);
    check.attention(idle);
    await check.idle();
    expect(complete).not.toHaveBeenCalled();
  });

  it('drops a verdict when the setting turns off or new work holds the session meanwhile', async () => {
    let enabled = true;
    let answer!: (result: PoHeadlessToolCompletionResult) => void;
    const off = fixture({ enabled: () => enabled }, () => new Promise((resolve) => (answer = resolve)));
    off.check.settled();
    off.check.attention(idle);
    await vi.waitFor(() => expect(answer).toBeDefined());
    enabled = false;
    answer(asks);
    await off.check.idle();
    expect(off.notify).not.toHaveBeenCalled();

    const busy = fixture({}, async () => {
      busy.setBackground({
        items: [{ provider: 'po-runner', id: 'r', sessionId: 's1', status: 'running' }],
        errors: [],
      });
      return asks;
    });
    busy.check.settled();
    busy.check.attention(idle);
    await busy.check.idle();
    expect(busy.notify).not.toHaveBeenCalled();
  });

  it('releases the idle hold when the host notice sink retires during a failed check', async () => {
    const onError = vi.fn(() => {
      throw new Error('Host activation ended.');
    });
    const holdChanged = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementation(() => {
        throw new Error('Work registration retired.');
      });
    const { check } = fixture({ onError, holdChanged }, async () => {
      throw new Error('provider failed');
    });
    check.settled();
    check.attention(idle);
    await expect(check.idle()).resolves.toBeUndefined();
    expect(holdChanged).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledOnce();
    expect(check.listActiveWork()).toEqual([]);
  });
  it('interrupts an unresponsive provider on disposal and leaves no active hold', async () => {
    const onError = vi.fn();
    const { check, complete, notify } = fixture({ onError }, () => new Promise(() => {}));
    check.settled();
    check.attention(idle);
    await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce());
    const request = complete.mock.calls[0]![1] as { signal: AbortSignal };
    expect(request.signal.aborted).toBe(false);
    check.dispose();
    await check.idle();
    expect(request.signal.aborted).toBe(true);
    expect(check.listActiveWork()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('stops polling when the run restarts and checks the next idle episode', async () => {
    const { check, setBackground, complete } = fixture({ pollMs: 60_000 });
    setBackground({ items: [{ provider: 'po-runner', id: 'r', sessionId: 's1', status: 'running' }], errors: [] });
    vi.useFakeTimers();
    try {
      check.settled();
      check.attention(idle);
      await vi.advanceTimersByTimeAsync(5);
      expect(complete).not.toHaveBeenCalled();
      check.started();
      await check.idle();
      expect(vi.getTimerCount()).toBe(0);
      setBackground({ items: [], errors: [] });
      check.settled();
      check.attention(idle);
      await vi.advanceTimersByTimeAsync(5);
      await check.idle();
      expect(complete).toHaveBeenCalledOnce();
    } finally {
      check.dispose();
      vi.useRealTimers();
    }
  });

  it('releases the hold on timeout even when the model ignores its signal', async () => {
    const { check, notify } = fixture({ timeoutMs: 10 }, () => new Promise(() => {}));
    check.settled();
    check.attention(idle);
    await check.idle();
    expect(notify).not.toHaveBeenCalled();
    expect(check.listActiveWork()).toEqual([]);
  });

  it('treats model output as untrusted', () => {
    const parse = (name: string, args: unknown) =>
      parseIdleCheckResult({
        toolCalls: [{ id: '1', name, arguments: args as Record<string, unknown> }],
        usage: { totalTokens: 0 },
      });
    expect(() => parseIdleCheckResult({ toolCalls: [], usage: { totalTokens: 0 } })).toThrow(/exactly one/);
    expect(() => parse('bash', {})).toThrow(/unknown/);
    expect(() => parse('session_finished', { extra: 1 })).toThrow(/unexpected/);
    expect(() => parse('needs_user_input', { summary: ' ' })).toThrow(/summary/);
    expect(() => parse('needs_user_input', { summary: 'x'.repeat(241) })).toThrow(/summary/);
    expect(() => parse('needs_user_input', { summary: 'ok', extra: 1 })).toThrow(/unexpected/);
    expect(parse('session_finished', {})).toEqual({ kind: 'finished' });
  });
});

it('coalesces deterministic stalls without model calls, rearms only on revision change', async () => {
  const overdue = { kind: 'overdue' as const, entityId: 'private', revision: 'a' };
  const escalated = { kind: 'escalated' as const, entityId: 'stop', revision: '1' };
  const stalls = vi.fn(async () => [overdue, overdue, escalated]);
  const { check, notify, complete } = fixture({ stalls });
  const run = async () => {
    check.started();
    check.settled();
    check.attention(idle);
    await check.idle();
  };
  await run();
  await run();
  expect(notify).toHaveBeenCalledOnce();
  expect(notify).toHaveBeenCalledWith(
    expect.objectContaining({ attention: true, body: 'Review overdue delegations and escalated blockers.' }),
  );
  escalated.revision = '2';
  await run();
  expect(notify).toHaveBeenCalledTimes(2);
  expect(complete).not.toHaveBeenCalled();
  const disabled = fixture({ stalls, enabled: () => false });
  disabled.check.settled();
  disabled.check.attention(idle);
  await disabled.check.idle();
  expect(stalls).toHaveBeenCalledTimes(3);
});

it('retains announced revisions across session restart and suppresses a pending approval', async () => {
  const journal = {};
  const stalls = async () => [{ kind: 'escalated' as const, entityId: 'b', revision: '1' }];
  async function run(active: boolean) {
    const { check, notify } = fixture(
      { stalls, approvalActive: async () => active },
      undefined,
      [],
      undefined,
      journal,
    );
    check.settled();
    check.attention(idle);
    await check.idle();
    check.dispose();
    return notify;
  }
  expect(await run(true)).not.toHaveBeenCalled();
  expect(await run(false)).toHaveBeenCalledOnce();
  expect(await run(false)).not.toHaveBeenCalled();
});
