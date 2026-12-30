import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import { ActorIn } from '../src/schemas/fastComputerUse';
import { createCatalog } from '../src/services/fastComputerUse/catalog';
import { ContextTimeline } from '../src/services/fastComputerUse/contextTimeline';
import { admittedGoal } from '../src/services/fastComputerUse/intent';
import { answerFor, sealFrame, sealRead } from '../src/services/fastComputerUse/reads';

function sample() {
  const node = {
    ref: 'native',
    role: 'AXScrollArea',
    label: 'List',
    enabled: true,
    secure: false,
    focused: true,
    actions: ['scroll'],
  };
  const screen = { snapshotId: 'original', elements: [node] };
  const aliases = { e1: node.ref };
  const image = { caption: 'Current list', data: 'YWJj', mimeType: 'image/png' };
  const direction = { words: 'Find the entry', seen: false };
  const frame = sealFrame({
    decisionRevision: 2,
    decisionId: 9,
    authorityEpoch: 3,
    stopEpoch: 1,
    parent: 8,
    revision: 4,
    goal: admittedGoal('goal', direction.words, 'person'),
    turn: { sequence: 7, words: direction.words, source: 'person', requestId: 'request', disposition: 'open' },
    sampleId: 5,
    capturedAt: 100,
    screen,
    aliases,
    catalog: createCatalog(screen, new Map(Object.entries(aliases)), {
      review: true,
      blocked: () => false,
      allows: () => false,
    }),
    evidence: { direction },
    versions: { direction: 7 },
    images: [image],
  });
  return { frame, node, screen, aliases, image, direction };
}
const up = { kind: 'scroll', elementRef: 'e1', direction: 'up', amount: 'line', expect: 'Earlier entry' };
const down = { kind: 'scroll', elementRef: 'e1', direction: 'down', amount: 'page', expect: 'Later page' };

function parse(read: ReturnType<typeof sealRead>, args: unknown) {
  return answerFor(read, [{ name: 'decide', arguments: args }]);
}
it('binds the single chosen action to its own immutable observation', () => {
  const read = sealRead(sample().frame, new ContextTimeline().project('actor', 9, 4));
  const input = JSON.parse(read.serializedInput);
  expect(Check(ActorIn, input)).toBe(true);
  expect(input).toMatchObject({ turn: 'Find the entry', actions: ['launch', 'scroll:e1'] });
  expect(input).not.toHaveProperty('options');
  for (const action of [up, down])
    expect(parse(read, { fact: 'List', action })).toMatchObject({
      read: {
        readId: read.readId,
        operation: { action: { direction: action.direction, amount: action.amount, elementRef: 'native' } },
      },
    });
  expect(read.operation).toBeUndefined();
});
it('detaches native observations, aliases, attachments and personal directions without freezing their sources', () => {
  const { frame, node, screen, aliases, image, direction } = sample();
  const timeline = new ContextTimeline();
  timeline.direct(true);
  const read = sealRead(frame, timeline.project('actor', 9, 4));
  expect(direction.seen).toBe(false);
  expect(screen.elements[0]).toBe(node);
  node.actions.pop();
  node.ref = 'later';
  screen.snapshotId = 'replacement';
  aliases.e1 = 'later';
  image.data = 'changed';
  direction.seen = true;
  direction.words = 'Stop';
  timeline.direct(true);
  expect(read.projection.direction).not.toBe(timeline.project('actor', 9, 4).direction);
  expect(read).toMatchObject({
    screen: { snapshotId: 'original', elements: [{ ref: 'native', actions: ['scroll'] }] },
    aliases: { e1: 'native' },
    images: [{ data: 'YWJj' }],
    evidence: { direction: { words: 'Find the entry', seen: false } },
  });
  for (const copy of [
    read,
    read.projection,
    read.images,
    read.images[0],
    read.aliases,
    read.screen.elements[0],
    read.evidence.direction,
    read.turn,
  ])
    expect(Object.isFrozen(copy)).toBe(true);
  expect(parse(read, { fact: 'List', action: up })).toMatchObject({
    read: { operation: { action: { snapshotId: 'original', elementRef: 'native' } } },
  });
});
it('rejects extra calls, malformed actions and unknown or stale aliases', () => {
  const read = sealRead(sample().frame, new ContextTimeline().project('actor', 9, 4));
  const fact = 'List';
  const args = { fact, action: up };
  const call = { name: 'decide', arguments: args };
  for (const calls of [[], [call, call], [{ ...call, name: 'propose' }]]) expect(answerFor(read, calls)).toBe('call');
  const json = JSON.stringify(args);
  expect(parse(read, json.slice(0, -2))).toEqual(parse(read, args));
  expect(parse(read, json.slice(0, -3))).toBe('schema');
  for (const extra of [
    { expect: ' ' },
    { region: [42] },
    { script: 'press()' },
    { approved: true },
    { snapshotId: 'other' },
    { elementRef: 'List' },
    { direction: null },
    { value: 42 },
    { kind: 'unknown' },
    { action: 'press' },
    { region: ['missing'] },
    { reason: { kind: 'press' } },
  ])
    expect(typeof parse(read, { fact, action: { ...up, ...extra } })).toBe('string');
  for (const bad of [
    { fact, options: [up] },
    { pick: 'A' },
    { ...args, ask: 'which?' },
    { ...args, action: [up, down] },
  ])
    expect(parse(read, bad)).toBe('schema');
  expect(parse(read, { fact, action: { ...up, region: ['e1'] } })).toMatchObject({
    read: { operation: { region: ['native'] } },
  });
  expect(
    parse(read, { fact, action: { ...up, region: [], app: null, value: '', confidence: 0.99 }, reason: 'ignored' }),
  ).toMatchObject({ read: { operation: { action: { elementRef: 'native' } } } });
});

it('Trial 74: takes a region beside the action, and still refuses unknown aliases and fields', () => {
  const { frame } = sample();
  const read = sealRead(frame, new ContextTimeline().project('actor', 9, 4));
  expect(parse(read, { fact: 'List', action: up, region: ['e1'] })).toMatchObject({
    output: { action: { region: ['e1'] } },
    read: { operation: { region: ['native'] } },
  });
  expect(parse(read, { fact: 'List', action: up, region: [] })).toMatchObject({ read: { operation: {} } });
  expect(parse(read, { fact: 'List', action: up, region: ['e9'] })).toBe('region_alias');
  expect(parse(read, { fact: 'List', action: up, target: 'e1' })).toEqual(parse(read, { fact: 'List', action: up }));
  expect(parse(read, { fact: 'List', action: { ...up, target: 'e1' } })).toBe('schema');
  expect(parse(read, { done: 'List', fact: 'List' })).toBe('schema');
});
it('Trial 74: the current goal is not a decision', () => {
  const { frame } = sample();
  const read = sealRead(frame, new ContextTimeline().project('actor', 9, 4));
  expect(parse(read, { goal: frame.goal.objective })).toBe('goal_unchanged');
});

it('changes a setting only for words of the person or the main agent, never because a step of the plan names it', () => {
  const { frame, node, aliases } = sample();
  const screen = { snapshotId: 'original', elements: [{ ...node, label: 'help off', actions: ['check'] }] };
  const readFor = (words: string, directions = '') =>
    sealRead(
      sealFrame({
        ...frame,
        goal: admittedGoal('goal', words, 'person'),
        turn: undefined,
        step: 'Session settings showing Help under Modes unchanged',
        screen,
        catalog: createCatalog(screen, new Map(Object.entries(aliases)), {
          review: true,
          blocked: () => false,
          allows: () => false,
        }),
        evidence: { directions },
      }),
      new ContextTimeline().project('actor', 9, 4),
    );
  const check = (asked?: string) => ({
    fact: 'Help is off.',
    action: { kind: 'check', elementRef: 'e1', expect: 'Help is on', ...(asked && { asked }) },
  });
  expect(parse(readFor('Show me around'), check())).toBe('setting_not_asked');
  expect(parse(readFor('Show me around'), check('showing Help under Modes unchanged'))).toBe('setting_not_asked');
  expect(parse(readFor('Show me around'), check('turn on Help'))).toBe('setting_not_asked');
  const asked = parse(readFor('Please turn on Help, then show me around'), check('Turn on help'));
  expect(asked).toMatchObject({ read: { operation: { kind: 'desktop', input: { kind: 'check' } } } });
  // The quote is for this check only. The Mac never gets it.
  expect(JSON.stringify((asked as { read: { operation: unknown } }).read.operation)).not.toContain('Turn on help');
  expect(parse(readFor('Show me around', 'main agent: "Turn on Help first"'), check('Turn on Help'))).toMatchObject({
    output: { action: { kind: 'check' } },
  });
});
