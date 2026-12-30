import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { expect, it, onTestFinished, vi } from 'vitest';

import { LiveAgentSession, speechMilliseconds } from '../src/services/liveAgentSession';
import { createVoiceNamespace } from '../src/services/voiceNamespace';
import { deliverVoiceLine } from '../src/services/voiceServer';

it('reports settled narration only, never treating realtime publication as audible playback', async () => {
  for (const outcome of ['completed', 'interrupted', 'superseded', 'failed', true, false] as const) {
    const receipt = vi.fn();
    const line = deliverVoiceLine(async () => outcome, receipt);
    expect(receipt).not.toHaveBeenCalled();
    expect(await line).toBe(outcome === 'completed' || outcome === true);
    expect(receipt).toHaveBeenCalledExactlyOnceWith(
      outcome === 'completed' || outcome === 'interrupted' ? outcome : 'unknown',
    );
  }
});
it('speaks one line in the middle of a task without closing the request', async () => {
  vi.useFakeTimers();
  try {
    const agent = new LiveAgentSession('source', 'hub-secret', vi.fn() as never);
    expect(await agent.say('Too early.', new AbortController().signal)).toBe(false);
    Object.assign(agent, { route: { activationId: 'a', routeGeneration: 1, transactionId: 't' }, selected: true });
    agent.onRunStart({ runId: 'run' });
    let heard: boolean | undefined;
    const said = agent.say('This is the Plugins page.', new AbortController().signal).then((value) => (heard = value));
    const events = (
      agent as unknown as { events: { kind?: string; runId?: string; assistantText?: string; requestIds: string[] }[] }
    ).events;
    expect(events).toMatchObject([
      { kind: 'spoken', runId: 'run', assistantText: 'This is the Plugins page.', requestIds: [] },
    ]);
    await vi.advanceTimersByTimeAsync(500);
    expect(heard).toBeUndefined();
    await vi.advanceTimersByTimeAsync(speechMilliseconds('This is the Plugins page.'));
    await said;
    expect(heard).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it('waits longer for a longer line, and never too long', () => {
  expect(speechMilliseconds('One two three four five six')).toBeGreaterThan(speechMilliseconds('One two'));
  expect(speechMilliseconds('word '.repeat(500))).toBe(20_000);
});

it('gives scripts a voice and refuses an empty line', async () => {
  const say = vi.fn(async () => true);
  const namespace = createVoiceNamespace({ sessionId: 's', say });
  const run = {
    caller: 'main',
    sessionId: 's',
    signal: new AbortController().signal,
    onDispose: vi.fn(),
  } as const;
  assertCodemodeContract({ namespace, run });
  const members = namespace.bind(run) as { say(text: unknown): Promise<{ spoken: boolean }> };
  expect(await members.say(' Now Discover. ')).toEqual({ spoken: true });
  expect(say).toHaveBeenCalledWith('Now Discover.', expect.anything());
  await expect(members.say('')).rejects.toThrow('one sentence');
});

it('passes news of the work to the call without waiting and without closing the request', () => {
  const agent = new LiveAgentSession('source', 'hub-secret', vi.fn() as never);
  agent.tell('Too early.', true);
  const { events } = agent as unknown as { events: { kind?: string; assistantText?: string; requestIds: string[] }[] };
  expect(events).toEqual([]);
  Object.assign(agent, { route: { activationId: 'a', routeGeneration: 1, transactionId: 't' }, selected: true });
  agent.tell('<cue say="Installed plugins"/>', true);
  agent.tell('<screen did="Typed in Search"/>', false);
  expect(events).toMatchObject([
    { kind: 'cue', assistantText: '<cue say="Installed plugins"/>', requestIds: [] },
    { kind: 'screen', assistantText: '<screen did="Typed in Search"/>', requestIds: [] },
  ]);
});

/** A call that is connected to this session, with what it was told aloud. */
function connected(pendingFeedback = () => undefined as unknown) {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const agent = new LiveAgentSession('source', 'hub-secret', vi.fn() as never, undefined, {
    client: { pendingFeedback, answerFeedback: () => true } as never,
    outcome: async () => '',
  });
  onTestFinished(() => agent.close());
  Object.assign(agent, { route: { activationId: 'a', routeGeneration: 1, transactionId: 't' }, selected: true });
  const { events } = agent as unknown as { events: { kind?: string; assistantText?: string }[] };
  return {
    agent,
    told: () => events.filter(({ kind }) => kind === 'cue').map(({ assistantText }) => assistantText),
  };
}

it('says where long work of the main agent stands, less and less often, until it ends', async () => {
  const { agent, told } = connected();
  agent.onRunStart({ runId: 'run' });
  agent.onToolExecutionStart({ runId: 'run', toolName: 'bash' });
  const content = [{ type: 'text', text: 'Comparing both price lists.' }];
  agent.onMessageUpdate({ runId: 'run', message: { role: 'assistant', content } });
  await vi.advanceTimersByTimeAsync(14_000);
  expect(told()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(told()).toEqual([
    '<work state="main agent still works" seconds="15">Now: Running a command. It last wrote: Comparing both price lists.</work>',
  ]);
  await vi.advanceTimersByTimeAsync(29_000);
  expect(told()).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(told()[1]).toBe('<work state="main agent still works" seconds="45">Nothing new since the last update.</work>');
  agent.onSettled({ runId: 'run' });
  await vi.advanceTimersByTimeAsync(300_000);
  expect(told()).toHaveLength(2);
});

it('says nothing while somebody speaks, Fast works, or a question waits for the person', async () => {
  let question: unknown;
  const { agent, told } = connected(() => question);
  agent.onRunStart({ runId: 'run' });
  for (let second = 0; second < 60; second += 10) {
    await vi.advanceTimersByTimeAsync(10_000);
    agent.callHasWords();
  }
  expect(told()).toEqual([]);
  question = { id: 'q', kind: 'input' };
  await vi.advanceTimersByTimeAsync(60_000);
  expect(told()).toEqual([]);
  question = undefined;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(told()).toHaveLength(1);
  agent.onSettled({ runId: 'run' });
  agent.onRunStart({ runId: 'fast-run' });
  agent.markFast('fast-run');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(told()).toHaveLength(1);
});

it('speaks into a silence while Fast works, as often as there are new steps, and less often without them', async () => {
  const { agent, told } = connected();
  agent.onRunStart({ runId: 'fast' });
  agent.markFast('fast');
  agent.fastNews('fast', { did: 'Typed in Address', step: '2 of 2', task: 'Find deals' });
  await vi.advanceTimersByTimeAsync(14_000);
  expect(told()).toEqual([]);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(told()).toEqual([
    expect.stringMatching(/^<cue step="2 of 2" say=".*Working on: Find deals\. Last: Typed in Address/u),
  ]);
  agent.fastNews('fast', { did: 'Pressed Enter' });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(told()).toHaveLength(2);
  expect(told()[1]).toContain('Pressed Enter');
  // Nothing new happens, so the next one takes twice as long.
  await vi.advanceTimersByTimeAsync(29_000);
  expect(told()).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(told()).toHaveLength(3);
  // It waits for the person or the main agent now.
  agent.fastNews('fast', undefined);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(told()).toHaveLength(3);
});
