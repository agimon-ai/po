import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { createFeedbackNamespace } from '../../src/services/feedbackNamespace';
import type { FeedbackSession } from '../../src/services/feedbackSession/type';

const params = {
  questions: [
    {
      question: 'Proceed?',
      header: 'Next',
      options: [
        { label: 'Yes', description: 'Go' },
        { label: 'No', description: 'Stop' },
      ],
    },
  ],
};

function setup() {
  const ask = vi.fn(async () => ({ id: 'f1', expiresAt: 1 }));
  const raise = vi.fn(async () => ({ id: 'b1', revision: 1, route: 'blocker', waitingFor: 'position' }));
  const decide = vi.fn(async () => undefined);
  const session = { ask, raise, decide } as unknown as FeedbackSession;
  const context = { sessionId: 's', selection: {} } as unknown as PoHeadlessExecutionContext;
  const run = {
    sessionId: 's',
    caller: 'main',
    background: false,
    toolCallId: 't1',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as unknown as PoCodemodeRun;
  const namespace = createFeedbackNamespace({ context, session });
  const methods = namespace.bind(run) as {
    ask(params: unknown): Promise<unknown>;
    decline(id: unknown, revision: unknown, reason: unknown): Promise<unknown>;
  };
  return { namespace, run, ask, raise, decide, methods };
}

describe('feedback.ask blocker', () => {
  it('saves a blocker as a lasting record and never as an expiring question', async () => {
    const { ask, raise, methods } = setup();
    const blocker = { action: 'Push to main', tried: ['rebase'], decision: 'Force push?' };
    expect(await methods.ask({ ...params, blocker })).toMatchObject({
      id: 'b1',
      route: 'blocker',
      text: expect.stringContaining('your supervisor'),
    });
    expect(raise).toHaveBeenCalledWith(
      JSON.stringify(['t1', 'Push to main']),
      { blocker, questions: params.questions },
      expect.anything(),
    );
    await expect(methods.ask({ ...params, expiresInMinutes: 5, blocker })).rejects.toThrow('no deadline');
    await expect(methods.ask({ ...params, updates: 'b1' })).rejects.toThrow('needs a blocker');
    expect(ask).not.toHaveBeenCalled();
    expect(raise).toHaveBeenCalledTimes(1);
  });

  it('keeps a plain question on its own path', async () => {
    const { ask, raise, methods } = setup();
    await methods.ask(params);
    expect((ask.mock.calls[0] as unknown[])[1]).toEqual(params);
    expect(raise).not.toHaveBeenCalled();
  });

  it('declines a blocker only with a reason and a revision', async () => {
    const { decide, methods } = setup();
    await expect(methods.decline('b1', 1, ' ')).rejects.toThrow('Say why');
    await expect(methods.decline('b1', undefined, 'No')).rejects.toThrow('revision');
    expect(decide).not.toHaveBeenCalled();
    await methods.decline('b1', 1, 'No');
    expect(decide).toHaveBeenCalledWith('b1', 1, { state: 'declined', reason: 'No' });
  });

  it('points to invalid fields and accepts a corrected question without duplicate delivery', async () => {
    const { ask, methods } = setup();
    const input = structuredClone(params);
    const question = input.questions[0]!;
    question.header = 'x'.repeat(17);
    question.options[1]!.label = 'x'.repeat(61);
    const attempt = methods.ask(input);
    await expect(attempt).rejects.toThrow(/questions\/0\/header: .*16/);
    await expect(attempt).rejects.toThrow(/options\/1\/label: .*60.*description/);
    expect(ask).not.toHaveBeenCalled();
    question.header = 'Round 10';
    question.options[1]!.label = 'Split the work';
    await methods.ask({ ...input, expiresInMinutes: 120 });
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('refuses invalid blockers before asking', async () => {
    const { ask, methods } = setup();
    await expect(methods.ask({ ...params, blocker: { action: 'A' } })).rejects.toThrow('Invalid feedback blocker');
    await expect(methods.ask({ ...params, blocker: { action: 'x'.repeat(301), decision: 'D' } })).rejects.toThrow(
      'blocker',
    );
    await expect(
      methods.ask({ ...params, blocker: { action: 'A', decision: 'D', tried: ['1', '2', '3', '4', '5', '6'] } }),
    ).rejects.toThrow('blocker');
    await expect(methods.ask({ ...params, blocker: { action: 'A', decision: 'D', extra: 1 } })).rejects.toThrow(
      'blocker',
    );
    expect(ask).not.toHaveBeenCalled();
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract(setup());
});
