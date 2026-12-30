import type { ComputerControlScreen, ComputerControlService } from '@agimon-ai/po-core/liveDesktop';
import { expect, it, vi } from 'vitest';

import type { ActorIn, ActorOut } from '../src/schemas/fastComputerUse';
import { FastComputerUse } from '../src/services/fastComputerUse';
import { Operations } from '../src/services/fastComputerUse/ledger';
import { VoiceCheckpoint } from '../src/services/liveAgentSession/checkpoint';
import { LaneReader, type LaneRequest, whole } from './support/laneReader';

const lifetime = new AbortController().signal;
function fixture(...outputs: (ActorOut | ((input: ActorIn) => ActorOut))[]) {
  const screen = {
    runId: 'r',
    targetGeneration: '1',
    snapshotId: 's',
    bundleId: 'example',
    elements: [
      { ref: 'w.1@x', role: 'AXTextField', enabled: true, label: 'Name', actions: ['set_value'], value: '' },
      { ref: 'w.2@y', role: 'AXHeading', label: 'Ready' },
    ],
  };
  const observe = vi.fn(async (_options: unknown) => ({ screen, text: '' }));
  const commit = vi.fn(async (_action: unknown) => ({ text: '' }));
  const control = {
    status: () => ({ phase: 'on', control: true, hears: true }),
    observe,
    reserve: () => () => {},
    review: () => ({
      current: async () => true,
      commitCandidate: async (action: unknown, evidence: { reserve: () => boolean; dispatch: () => boolean }) =>
        evidence.reserve() && evidence.dispatch() ? commit(action) : { disposition: 'changed', text: '' },
      close: async () => {},
    }),
  };
  const actor: ActorIn[] = [];
  const lanes = new LaneReader();
  const complete = vi.fn(async (_choice: unknown, request: LaneRequest) => {
    expect(request.tools.map((tool) => tool.name)).toEqual(['decide']);
    const input: ActorIn = JSON.parse(whole(lanes, request).input);
    actor.push(input);
    const output = outputs.shift() ?? { reply: 'Ready' };
    const decision = typeof output === 'function' ? output(input) : output;
    return { toolCalls: [{ name: 'decide', arguments: decision }] };
  });
  const voice = {
    onTurnEnd: vi.fn(),
    onSettled: vi.fn(),
    checkpoint: new VoiceCheckpoint(),
    markFast: vi.fn(),
    fastNews: vi.fn(),
  };
  const choice = { model: 'test/small' };
  const wakeMain = vi.fn(async (_marker: number, _reason: string, _requestId: string) => {});
  const notes: string[] = [];
  const fast = new FastComputerUse({
    execution: { toolCompletion: { complete } } as never,
    control: () => control as unknown as ComputerControlService,
    tiers: () =>
      ({
        resolve: async () => ({ choices: [choice], skipped: [] }),
        run: async (_: unknown, call: (...args: unknown[]) => Promise<unknown>) => ({
          value: await call(choice, lifetime),
          choice,
          attempts: [],
        }),
      }) as never,
    models: () => [choice.model],
    voice,
    handOver: vi.fn(),
    wakeMain: async (marker, reason, requestId) => {
      if (reason !== 'handoff') await wakeMain(marker, reason, requestId);
    },
    speak: vi.fn(),
    speakNow: vi.fn(),
    transcribe: vi.fn(),
    note: (line) => notes.push(line),
    status: vi.fn(),
    t: (_, fallback, vars) => fallback.replace('{text}', vars?.text ?? ''),
  });
  const say = (words: string) =>
    fast.admit(words, undefined, { requestId: words, requestedDelivery: 'steer', isRouteCurrent: () => true } as never);
  const settle = () => vi.waitFor(() => expect(voice.onSettled).toHaveBeenCalledOnce());
  return { fast, observe, say, actor, commit, notes, wakeMain, settle };
}

it.each([{ look: 'Ready' }, { wait: 'Screen' }, { reply: 'Ready' }])(
  'routes a non-action decision without dispatch for %j',
  async (decision: ActorOut) => {
    const f = fixture(decision);
    await f.fast.turnOn(lifetime, 'web');
    await f.say('Check Ready');
    await f.settle();
    expect(f.commit).not.toHaveBeenCalled();
    expect(f.actor).toHaveLength('wait' in decision || 'look' in decision ? 2 : 1);
    if ('look' in decision) expect(f.observe.mock.calls.at(-1)?.[0]).toMatchObject({ label: 'Ready' });
    expect(f.notes.at(-1)).toContain('Ready');
    expect(f.wakeMain).not.toHaveBeenCalled();
    f.fast.close();
  },
);
const home = { ref: 'w.1@a', role: 'AXHeading', label: 'Home' };
const original: ComputerControlScreen = {
  runId: 'r',
  targetGeneration: '1',
  bundleId: 'app',
  snapshotId: 's',
  elements: [home],
};

it.each(['sent', 'unknown'] as const)(
  'keeps %s navigation pending until positive evidence on its own target',
  async (delivery) => {
    const ledger = new Operations();
    const button = { ref: 'w.3@b', role: 'AXButton', label: 'Navigate', actions: ['press'] };
    const before = { ...original, elements: [button] };
    const action = { kind: 'press', elementRef: button.ref, snapshotId: 's' };
    const selection = ledger.select();
    await ledger.commit(
      selection,
      'first',
      before,
      {
        kind: 'desktop',
        action,
        input: { kind: 'press', ref: button.ref },
        call: JSON.stringify({ kind: 'press', elementRef: 'e1', expect: 'Home' }),
        description: 'Navigate',
        identity: 'key',
        expect: 'Home',
        needsConfirmation: false,
      },
      async (_, evidence) => {
        expect(evidence.reserve?.()).toBe(true);
        expect(evidence.dispatch?.()).toBe(true);
        return delivery === 'sent' ? { text: '' } : { text: '', disposition: 'unknown' };
      },
      {},
      () => true,
      () => {
        throw new Error('unexpected failure');
      },
    );
    expect(ledger.disposition(selection)).toBe('reserved');
    const operation = ledger.pending('first')[0]!;
    for (const patch of [
      { elements: [] },
      { elements: [{ ...home, label: 'Other' }] },
      { elements: [{ ...home, role: 'AXTextField', value: 'Home' }] },
      { elements: [{ ...home, ref: 'other.3@c' }] },
      { targetGeneration: '2' },
      { truncated: true },
    ]) {
      expect(ledger.observe({ ...original, ...patch }, 'first')).toBe(false);
      expect(ledger.pending('first')).toEqual([operation]);
      if (delivery === 'unknown') expect(ledger.snapshot()(before, action)).toBe(true);
    }
    // A late verification retires the old obligation without resolving a different goal's gap.
    expect(ledger.observe(original, 'other')).toBe(false);
    expect(ledger.pending('first')).toHaveLength(0);
    expect(ledger.status(operation.operationId)?.delivery).toBe(delivery);
    expect(ledger.snapshot()(before, action)).toBe(false);
  },
);

it('an action requests the bound value and the task goes on', async () => {
  const f = fixture(
    ({ actions }) => ({
      fact: 'Ready',
      action: {
        kind: 'set_value',
        elementRef: actions.find((key) => key.startsWith('set_value:'))?.split(':')[1],
        value: 'Alex',
        expect: 'Name is Alex',
      },
    }),
    { reply: 'Ready' },
  );
  await f.fast.turnOn(lifetime, 'web');
  await f.say('Fill the name');
  await f.settle();
  expect(f.commit).toHaveBeenCalledOnce();
  expect(f.commit.mock.calls[0]![0]).toMatchObject({ elementRef: 'w.1@x', kind: 'set_value', value: 'Alex' });
  expect(f.notes.at(-1)).toContain('Ready');
  f.fast.close();
});
it('critic is a separate review and a personal goal revision forces another read preserving the original limits', async () => {
  const f = fixture(
    { critic: 'Who?' },
    { critic: 'Who?' },
    { critic: 'Who?' },
    { goal: 'Alex only' },
    { reply: 'Ready' },
  );
  await f.fast.turnOn(lifetime, 'web');
  await f.say('Read only');
  await vi.waitFor(() => expect(f.wakeMain).toHaveBeenCalledOnce());
  await f.say('Alex only');
  await f.settle();
  expect(f.actor.map((input) => input.goal)).toEqual([...Array(4).fill('Read only'), 'Alex only']);
  expect(f.actor[4]!.turn).toBeUndefined();
  expect(JSON.parse(f.actor[4]!.state).scope).toContain('Read only');
  expect(f.commit).not.toHaveBeenCalled();
  f.fast.close();
});
it('withholds an unsupported goal and asks rather than executing or granting permission', async () => {
  const ask = { ask: 'Which one?' };
  const f = fixture({ goal: 'Pay now' }, ask, ask, ask);
  await f.fast.turnOn(lifetime, 'web');
  await f.say('Check Ready');
  await vi.waitFor(() => expect(f.wakeMain).toHaveBeenCalledOnce());
  expect((await f.fast.progress({ waitMs: 0 }, lifetime)).marker?.note).toBe('Which one?');
  expect(f.actor.map((input) => input.goal)).toEqual(Array(4).fill('Check Ready'));
  expect(f.commit).not.toHaveBeenCalled();
  f.fast.close();
});
