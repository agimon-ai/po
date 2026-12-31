import type { ComputerControlScreen } from '@agimon-ai/po-core/liveDesktop';
import { Check } from 'typebox/value';
import { expect, it } from 'vitest';

import { isActorIn, ActorOut } from '../src/schemas/fastComputerUse';
import { ScreenDecisions } from '../src/services/fastComputerUse/decision';
import { MainReview } from '../src/services/fastComputerUse/mainReview';
import { Reactions } from '../src/services/fastComputerUse/reactions';

it('requires a closed, nonblank role input and a unique action list', () => {
  const base = { goal: 'Show #42. Read only.', state: 'List visible.' };
  expect(isActorIn({ ...base, actions: [] })).toBe(true);
  expect(isActorIn({ ...base, turn: undefined, actions: [] })).toBe(true);
  for (const actions of [['x', 'x'], [' '], [1], undefined]) expect(isActorIn({ ...base, actions })).toBe(false);
  expect(isActorIn({ ...base, turn: 'Status?', actions: [] })).toBe(true);
  expect(isActorIn({ ...base, actions: ['press:e1'] })).toBe(true);
  for (const extra of [
    { options: { D: 'Open' } },
    { options: { B: '\t' } },
    { turn: ' ' },
    { goal: '' },
    { state: '\n' },
    { options: {} },
  ])
    expect(isActorIn({ ...base, actions: [], ...extra })).toBe(false);
});

it('accepts one closed action with evidence, never alternatives or a letter', () => {
  const action = { kind: 'press', expect: 'Visible' };
  const fact = 'Current view';
  expect(Check(ActorOut, { action, fact })).toBe(true);
  for (const bad of [
    { action },
    { action, fact: ' ' },
    { action, fact, reply: 'yes' },
    { fact, options: [action] },
    { pick: 'A' },
    { action: [action], fact },
  ])
    expect(Check(ActorOut, bad)).toBe(false);
  for (const extra of [{ kind: '' }, { expect: ' ' }, { value: ' ' }, { score: 1 }])
    expect(Check(ActorOut, { fact, action: { ...action, ...extra } })).toBe(false);
});

it('accepts exactly one of the eight non-action branches', () => {
  const keys = ['look', 'wait', 'reply', 'ask', 'check', 'critic', 'plan', 'goal'];
  for (const key of keys) {
    const item = { [key]: 'The list is visible.' };
    expect(Check(ActorOut, item)).toBe(true);
    for (const k of keys.filter((k) => k !== key)) expect(Check(ActorOut, { ...item, [k]: 'C' })).toBe(false);
    for (const bad of [null, 1, '', '  ', [], {}]) expect(Check(ActorOut, { [key]: bad })).toBe(false);
  }
  for (const bad of [{ pick: 'D' }, { pick: 'a' }, { reply: 'x', say: 'y' }, {}, null, []])
    expect(Check(ActorOut, bad)).toBe(false);
});

const claim = { step: 'Open Orders', expected: 'Orders page' };
const open = { kind: 'press' as const, ref: '1-0.1@a' };

it('reserves one immutable step and invalidates unsent selections on steering', () => {
  const chain = new Reactions();
  const ticket = chain.ticket();
  expect(chain.ticket()).toEqual(ticket);
  const reserve = { type: 'claim' as const, ticket, ...claim };
  expect(chain.apply({ ...reserve, ticket: { ...ticket, parent: 9 } })).toBe(false);
  expect(chain.apply(reserve)).toBe(true);
  expect(chain.apply(reserve)).toBe(false);
  expect(Object.isFrozen(chain.head)).toBe(true);
  for (const invalid of [{ owner: 2 }, { revision: 0 }, { parent: 1 }])
    expect(chain.apply({ type: 'send', ticket: { ...ticket, ...invalid } })).toBe(false);
  chain.apply({ type: 'redirect' });
  expect(chain.head).toBeUndefined();
  expect(chain.apply({ type: 'send', ticket })).toBe(false);
  expect(chain.apply({ ...reserve, ticket: { ...chain.ticket(), revision: ticket.revision } })).toBe(false);
  expect(chain.begin(claim)).toBeGreaterThan(ticket.owner);
});

it('keeps predictions and controls out of evidence and never schedules a predicted action', () => {
  const chain = new Reactions();
  const input = {
    ...open,
    ...claim,
    forecasts: [
      { kind: 'press' as const, label: 'Pending', page: 'Shop: Orders', role: 'AXButton', expected: 'Pending orders' },
    ],
  };
  const owner = chain.begin(input)!;
  input.expected = 'Other page';
  expect(chain.head).toEqual({ ...claim, owner, parent: 0, revision: 1 });
  expect(chain.apply({ type: 'observe', owner, result: 'early' })).toBe(false);
  expect(chain.apply({ type: 'receipt', owner, outcome: 'sent' })).toBe(true);
  expect(chain.apply({ type: 'observe', owner: owner + 1, result: 'late' })).toBe(false);
  expect(chain.begin(claim)).toBeUndefined();
  expect(chain.apply({ type: 'observe', owner, result: 'loading' })).toBe(true);
  expect(chain.context().observed[0]).toMatchObject({ ...claim, actionId: owner, result: 'loading' });
  expect(chain.context().pending).toEqual([]);
  expect(chain.head).toBeUndefined();
  expect(chain.ticket().parent).toBe(owner);
});

it.each(['sent', 'unknown', 'unsent'] as const)('accepts only the active %s receipt through steering', (outcome) => {
  const chain = new Reactions();
  const owner = chain.begin(claim)!;
  chain.apply({ type: 'redirect' });
  expect(chain.begin(claim)).toBeUndefined();
  expect(chain.apply({ type: 'receipt', owner: owner + 1, outcome })).toBe(false);
  expect(chain.apply({ type: 'receipt', owner, outcome })).toBe(true);
  expect(chain.apply({ type: 'receipt', owner, outcome: 'sent' })).toBe(false);
  chain.apply({ type: 'redirect' });
  expect(chain.apply({ type: 'observe', owner, result: 'fresh' })).toBe(outcome !== 'unsent');
  if (outcome !== 'unsent') expect(chain.context().observed.at(-1)).toMatchObject({ outcome, revision: 1 });
  expect(chain.view).toEqual({ revision: 3, base: outcome === 'unsent' ? 0 : owner });
  expect(chain.begin({ step: 'focus', expected: 'Other field' })).toBeGreaterThan(owner);
});

it('keeps one owed review until Main decides or stops, with at most one reminder', () => {
  const main = new MainReview();
  main.apply({ type: 'park', marker: 2 });
  expect(main.apply({ type: 'decide', marker: 1, outcome: 'complete' })).toBeUndefined();
  expect(main.pending).toBe(2);
  expect(main.apply({ type: 'timeout', marker: 2 })).toBe('reminder');
  expect(main.apply({ type: 'timeout', marker: 2 })).toBe('unresolved');
  expect(main.apply({ type: 'timeout', marker: 2 })).toBeUndefined();
  expect(main.apply({ type: 'decide', marker: 2, outcome: 'complete' })).toBe('settled');
  expect(main.apply({ type: 'decide', marker: 2, outcome: 'complete' })).toBeUndefined();
  main.apply({ type: 'park', marker: 3 });
  main.apply({ type: 'stop' });
  expect(main.apply({ type: 'timeout', marker: 3 })).toBeUndefined();
  expect(main.pending).toBeUndefined();
});

const screen = (value: string, snapshotId = 'one'): ComputerControlScreen => ({
  snapshotId,
  elements: [
    { ref: '1-0.1@a', label: 'Digit', role: 'AXButton' },
    { ref: '1-0.2@b', role: 'AXStaticText', value },
  ],
});
const signal = new AbortController().signal;
const press = { kind: 'press', elementRef: '1-0.1@a' };
it('retires the previous ACT on steering, even with identical captures and wall time', () => {
  const stream = new ScreenDecisions();
  const a = stream.begin(screen('1'), 200, signal);
  expect(a.advance('assessed')).toBe(true);
  stream.redirect(false);
  const b = stream.begin(screen('1'), 200, signal);
  expect(a.signal.aborted).toBe(true);
  expect(a.advance('proposed')).toBe(false);
  expect(a.advance('send')).toBe(false);
  expect(b.revision).toBeGreaterThan(a.revision);
  expect(b.advance('send')).toBe(false);
  expect(b.advance('assessed')).toBe(true);
  expect(b.advance('proposed')).toBe(true);
  expect(b.advance('send')).toBe(true);
  expect(b.advance('send')).toBe(false);
});
it('does not revive the original decision when a state returns', () => {
  const stream = new ScreenDecisions();
  const a = stream.begin(screen('1'), 200, signal);
  stream.begin(screen('10'), 201, signal);
  const b = stream.begin(screen('1'), 199, signal);
  expect(a.hash).toEqual(b.hash);
  expect(b.sequence).toBeGreaterThan(a.sequence);
  expect(a.advance('assessed')).toBe(false);
});
it('reports an unchanged display without vetoing a fresh decision', () => {
  const stream = new ScreenDecisions();
  stream.sent(screen('1'), press, false);
  expect(stream.effect(screen('1', 'two'))).toBe('no visible change');
});
it('keeps the uncertainty as feedback across a correction', () => {
  const stream = new ScreenDecisions();
  stream.sent(screen('1'), press, true);
  stream.redirect(false);
  expect(stream.effect(screen('2'))).toContain('receipt unknown');
});

const field = {
  ref: 'w.1.1@a',
  role: 'AXTextField',
  label: 'Search Store Name',
  enabled: true,
  value: 'sample',
  focused: true,
  actions: ['set_value', 'focus', 'key_press'],
};
const form: ComputerControlScreen = {
  snapshotId: 'form',
  elements: [
    field,
    { ...field, ref: 'w.1.2@b', label: 'Location', value: '' },
    { ...field, ref: 'w.1.3@c', label: 'Private', secure: true, value: '' },
    { ...field, ref: 'w.1.4@d', label: 'Inactive', enabled: false, value: '' },
    { ...field, ref: 'w.1.5@e', label: 'Address and search bar', value: '' },
    { ...field, ref: 'w.2.1@f', label: 'Other form', value: '' },
    { ref: 'w.1.6@g', role: 'AXButton', enabled: true, label: 'Search', actions: ['press'] },
    { ref: 'w.3@h', role: 'AXTab', label: 'Sample - External Search', enabled: true, actions: ['press'] },
  ],
};
const aliases = new Map(form.elements.map((node, i) => ['e2_' + (i + 1), node.ref]));
const write = { kind: 'set_value', elementRef: field.ref, value: field.value };
const enter = { kind: 'key_press', elementRef: field.ref, key: 'Enter' };
it('offers only supported, current refs for a confirmed input, without copying any field contents', () => {
  const s = new ScreenDecisions();
  s.sent(form, write, false);
  const { toolResult } = s.feedback(form, aliases);
  expect(toolResult?.nextActions.filter((a) => a.tool === 'act')).toEqual([
    expect.objectContaining({ ref: 'e2_1', kind: 'key_press', key: 'Enter' }),
    expect.objectContaining({ ref: 'e2_2', kind: 'set_value' }),
    expect.objectContaining({ ref: 'e2_7', kind: 'press' }),
  ]);
  expect(JSON.stringify(toolResult)).not.toContain('sample');
  expect(s.feedback(form, new Map()).toolResult?.nextActions.some((a) => a.tool === 'act')).toBe(false);
});
it('does not suggest submitting an edited value', () => {
  const s = new ScreenDecisions();
  s.sent(form, write, false);
  s.sent(form, { kind: 'focus', elementRef: field.ref }, false);
  const changed = { ...form, elements: [{ ...field, value: 'another value' }] };
  expect(s.feedback(changed, aliases).toolResult?.nextActions.some((a) => a.tool === 'act')).toBe(false);
});
it('never recommends a submission for an unresolved write or a non-search text area', () => {
  for (const mode of ['uncertain', 'message']) {
    const s = new ScreenDecisions();
    const screen = {
      ...form,
      elements: [{ ...field, role: 'AXTextArea', label: 'Message', value: mode === 'uncertain' ? '' : field.value }],
    };
    s.sent(screen, write, mode === 'uncertain');
    expect(s.feedback(screen, aliases).toolResult?.nextActions.some((a) => a.tool === 'act')).toBe(false);
  }
});
it('does not infer submission or restrict navigation from a previous Enter', () => {
  const s = new ScreenDecisions();
  s.sent(form, write, false);
  s.sent(form, enter, false);
  expect(s.feedback(form, aliases)).toMatchObject({
    previousEffect: 'no visible change',
    toolResult: { kind: 'key_press', outcome: 'sent' },
  });
});
it('drops old suggestions on steering without inferring that a key was delivered', () => {
  const s = new ScreenDecisions();
  s.sent(form, write, false);
  s.sent(form, enter, true);
  expect(s.feedback(form, aliases).toolResult).toMatchObject({ kind: 'key_press', outcome: 'unknown' });
  s.redirect(false);
  expect(s.feedback(form, aliases).toolResult).toBeUndefined();
  expect(s.effect(form)).toContain('receipt unknown');
});

it('retires the old field suggestion without vetoing recovery after a search press', () => {
  const s = new ScreenDecisions();
  const submit = { kind: 'press', elementRef: 'w.1.6@g' };
  s.sent(form, write, false);
  s.sent(form, submit, false);
  expect(s.feedback(form, aliases).toolResult?.nextActions.some((a) => a.tool === 'act')).toBe(false);
});
it('offers focus instead of Enter, then rebuilds the hint from the fresh observation', () => {
  const s = new ScreenDecisions();
  const idle = { ...form, elements: [{ ...field, focused: false, actions: ['focus'] }] };
  s.sent(form, write, false);
  const actions = s.feedback(idle, aliases).toolResult?.nextActions.filter((a) => a.tool === 'act');
  expect(actions).toEqual([expect.objectContaining({ kind: 'focus', ref: 'e2_1' })]);
  s.sent(idle, { kind: 'focus', elementRef: field.ref }, false);
  expect(s.feedback(form, new Map([['e3_1', field.ref]])).toolResult?.nextActions).toContainEqual(
    expect.objectContaining({ kind: 'key_press', ref: 'e3_1' }),
  );
});
it('does not suggest a write when a receipt is unknown or a filtered look is empty', () => {
  const s = new ScreenDecisions();
  s.sent(form, write, true);
  expect(s.feedback(screen('1'), new Map()).toolResult).toMatchObject({
    outcome: 'unknown',
    nextActions: [{ tool: 'look' }, { tool: 'checkpoint' }],
  });
  s.feedback(form, aliases);
  s.next.record('look', 'no matches');
  expect(s.feedback(form, aliases).toolResult?.nextActions.map((a) => a.tool)).toEqual(['look', 'checkpoint']);
});
