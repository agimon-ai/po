import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import nativeGroup from '../../src/extensions/(frontend)/activity-group/approval.native';
import webGroup from '../../src/extensions/(frontend)/activity-group/approval.web';
import * as web from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore';
import * as native from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityStore.native';
import { createApprovalPresentation } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalPresentation';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

vi.mock('@agimon-ai/po-native-components', () => ({ ShieldIcon: () => null }));
vi.mock('@agimon-ai/po-core/native', () => import('@agimon-ai/po-core/web'));
const a: ApprovalCardWire = {
  id: 'a',
  revision: 1,
  state: 'pending',
  title: 'Review',
  summary: 'Check',
  toolCallId: 'call',
  operation: { kind: 'tool', name: 'test' },
  requirement: 'human',
};
const b = { ...a, id: 'b' };
const session = 'host/session';
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});
function setup(...approvals: ApprovalCardWire[]) {
  const answer = vi.fn<() => Promise<string | undefined>>().mockResolvedValue(undefined);
  const activity = { approvals, answers: {} };
  const store = createApprovalPresentation(() => ({ ...activity }), answer);
  const mount = store.mount(session);
  return { store, answer, mount, activity };
}

it.each([
  { kind: 'tool', name: 'complete_plan' },
  { kind: 'codemode', name: 'goal.closePaused' },
] as const)('shows $name in just one place across Review, Later, timeout and unmount', (operation) => {
  const card: ApprovalCardWire = { ...a, operation };
  const { store, mount, activity } = setup(card, b);
  const rail = () => store.railCards(session, activity.approvals);
  expect(store.prompt(session)).toEqual(card);
  expect(rail()).toEqual([b]);
  expect(store.railCards('another', [card])).toEqual([card]);
  const revised = { ...card, revision: 2 };
  expect(store.railCards(session, [revised])).toEqual([revised]);
  store.later(session, card);
  expect(store.prompt(session)).toEqual(b);
  expect(rail()).toEqual([card]);
  store.review(session, card);
  expect(rail()).toEqual([b]);
  vi.advanceTimersByTime(15000);
  expect(rail()).toEqual([card]);
  store.review(session, card);
  mount.unmount();
  expect(rail()).toEqual([card, b]);
});

it('advances in queue order without writes or calls; Review targets the exact card after switches and replay', () => {
  const { store, activity, answer, mount } = setup(a, b);
  vi.advanceTimersByTime(10000);
  activity.approvals = [{ ...a }, { ...b }];
  store.sync();
  vi.advanceTimersByTime(4999);
  expect(store.prompt(session)).toEqual(a);
  vi.advanceTimersByTime(1);
  expect(store.prompt(session)).toEqual(b);
  store.later(session, b);
  expect(store.prompt(session)).toBeUndefined();
  mount.unmount();
  store.mount('another');
  expect(store.prompt('another')).toEqual(a);
  store.mount(session);
  store.sync();
  expect(store.prompt(session)).toBeUndefined();
  store.review(session, a);
  store.review(session, b);
  expect(store.prompt(session)).toEqual(b);
  expect(activity).toEqual({ approvals: [a, b], answers: {} });
  expect(answer).not.toHaveBeenCalled();
});

it.each([
  'hover',
  'focus',
  'accessibility',
  'touch',
  'pointer',
  'scroll',
  'preview',
  'evidence',
  'editing',
  'hidden',
  'background',
  'unfocused',
  'offline',
  'blocking',
  'locked',
] as const)('pauses for %s and restarts only after the last pause', (reason) => {
  const { store, mount } = setup(a);
  vi.advanceTimersByTime(14999);
  mount.pause(reason, true);
  vi.advanceTimersByTime(30000);
  store.setFeedback(session, a, 'draft');
  mount.pause(reason, false);
  vi.advanceTimersByTime(30000);
  expect(store.prompt(session)).toEqual(a);
  store.setFeedback(session, a, '');
  vi.advanceTimersByTime(14999);
  expect(store.prompt(session)).toEqual(a);
  vi.advanceTimersByTime(1);
  expect(store.prompt(session)).toBeUndefined();
});

it('preserves drafts across Later, unmount and Review but drops them on replacement or removal', () => {
  const { store, mount, activity } = setup(a);
  store.setFeedback(session, a, 'draft');
  store.later(session, a);
  mount.unmount();
  store.sync();
  store.review(session, a);
  vi.advanceTimersByTime(20000);
  expect(store.feedback(session, a)).toBe('draft');
  store.mount(session);
  store.later(session, a);
  const revised = { ...a, revision: 2 };
  activity.approvals = [revised];
  store.sync();
  expect(store.prompt(session)).toEqual(revised);
  expect(store.feedback(session, revised)).toBe('');
  store.later(session, revised);
  const changed = { ...revised, content: 'updated' };
  activity.approvals = [changed, b];
  store.sync();
  expect(store.prompt(session)).toEqual(changed);
  store.setFeedback(session, changed, 'note');
  activity.approvals = [b];
  store.sync();
  expect(store.prompt(session)).toEqual(b);
  expect(store.feedback(session, changed)).toBe('');
  activity.approvals = [];
  store.sync();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['approve', 'deny'] as const)(
  'sends %s once without optimism, pauses on failure and permits retry',
  async (decision) => {
    const { store, answer } = setup(a);
    answer.mockResolvedValueOnce('failed');
    const request = store.decide(session, a, decision, false);
    expect(store.busy(session, a)).toBe(true);
    void store.decide(session, a, decision, false);
    vi.advanceTimersByTime(30000);
    expect(store.prompt(session)).toEqual(a);
    await request;
    expect(store.busy(session, a)).toBe(false);
    vi.advanceTimersByTime(30000);
    expect(store.prompt(session)).toEqual(a);
    expect(answer).toHaveBeenCalledTimes(1);
    expect(answer).toHaveBeenCalledWith(
      session,
      'a',
      'decide',
      { id: 'a', revision: 1, decision },
      { optimistic: false },
    );
    store.setFeedback(session, a, ' note ');
    await store.decide(session, a, decision, false);
    expect(answer).toHaveBeenLastCalledWith(
      session,
      'a',
      'decide',
      { id: 'a', revision: 1, decision, feedback: 'note' },
      { optimistic: false },
    );
    expect(store.prompt(session)).toBeUndefined();
  },
);

it('rejects stale, offline, unavailable and view-only actions', async () => {
  const { store, answer, activity } = setup(a);
  await store.decide(session, a, 'approve', true);
  for (const card of [
    { ...a, revision: 2 },
    { ...a, sessionGone: true },
    { ...a, canDecide: false },
    { ...a, state: 'running' },
  ] as const) {
    activity.approvals = [card];
    store.sync();
    await store.decide(session, a, 'approve', false);
  }
  expect(answer).not.toHaveBeenCalled();
});

it.each([web, native])(
  'binds presentation to the runtime, synchronizes authoritative removal and cancels on disposal',
  async (platform) => {
    const invokeServerMethod = vi.fn(async () => ({ cards: [], nextOffset: null }));
    const stop = platform.startApprovalRuntime({
      hostMethods: false,
      invokeServerMethod,
      onHubConnected: () => () => {},
    } as never);
    await Promise.resolve();
    const store = platform.approvalPresentationFor(session)!;
    const publish = (...approvals: ApprovalCardWire[]) =>
      platform.approvalActivity.update(session, () => ({ approvals, answers: {} }));
    publish(a, b);
    store.mount(session);
    store.later(session, a);
    expect(store.prompt(session)).toEqual(b);
    publish(a);
    expect(store.prompt(session)).toBeUndefined();
    publish(a, b);
    stop();
    expect(vi.getTimerCount()).toBe(0);
    expect(store.prompt(session)).toBeUndefined();
    expect(platform.approvalPresentationFor(session)).toBeUndefined();
    expect(invokeServerMethod.mock.calls.length).toBe(platform === web ? 0 : 1);
  },
);

it('suspends on a disconnected snapshot, resumes on reconnect, and routes only explicit decisions', async () => {
  const invokeServerMethod = vi.fn(async () => ({ ok: true }));
  const stop = web.startApprovalRuntime({ hostMethods: false, invokeServerMethod } as never);
  try {
    const store = web.approvalPresentationFor(session)!;
    const publish = (snapshotError?: string) =>
      web.approvalActivity.update(session, () => ({ approvals: [a], answers: {}, snapshotError }));
    publish();
    store.mount(session);
    vi.advanceTimersByTime(14000);
    publish('Disconnected');
    vi.advanceTimersByTime(30000);
    await store.decide(session, a, 'approve', false);
    expect(invokeServerMethod).not.toHaveBeenCalled();
    publish();
    vi.advanceTimersByTime(14999);
    expect(store.prompt(session)).toEqual(a);
    vi.advanceTimersByTime(1);
    expect(store.prompt(session)).toBeUndefined();
    expect(invokeServerMethod).not.toHaveBeenCalled();
    store.review(session, a);
    await store.decide(session, a, 'deny', false);
    expect(invokeServerMethod).toHaveBeenCalledExactlyOnceWith({
      mount: { scope: 'session', sessionId: session },
      service: 'approval',
      method: 'decide',
      input: { id: 'a', revision: 1, decision: 'deny' },
    });
    // Confirmed answers settle the card at once instead of waiting for the next snapshot.
    expect(web.approvalActivity.store.state[session]?.answers).toEqual({ a: 'deny' });
  } finally {
    stop();
    web.approvalActivity.reset();
  }
});

it.each([
  ['web', webGroup, web],
  ['native', nativeGroup, native],
] as const)('counts pending decisions independently of transient handoff on %s', (_platform, group, client) => {
  const counts = group.attentionCountSource!;
  const notify = vi.fn();
  const stop = counts.subscribe(session, notify);
  try {
    client.approvalActivity.update(session, () => ({
      approvals: [a, b, { ...a, id: 'gone', sessionGone: true }, { ...b, id: 'readonly', canDecide: false }],
      answers: {},
    }));
    expect(notify).toHaveBeenCalled();
    expect(counts.getSnapshot(session)).toBe(2);
    expect(counts.getSnapshot('another')).toBe(0);
    const store = createApprovalPresentation(
      (id) => client.approvalActivity.select(client.approvalActivity.store.state, id),
      vi.fn(),
    );
    store.later(session, a);
    expect(counts.getSnapshot(session)).toBe(2);
    client.approvalActivity.update(session, (current) => ({ ...current, approvals: [b] }));
    expect(counts.getSnapshot(session)).toBe(1);
  } finally {
    stop();
    client.approvalActivity.reset();
  }
});

it.each([
  ['web session', web, false],
  ['web host', web, true],
  ['phone host', native, true],
] as const)('forwards a private receipt on the %s decision method', async (_, platform, hostMethods) => {
  const invokeServerMethod = vi.fn(async () => ({ ok: true, cards: [], nextOffset: null }));
  const stop = platform.startApprovalRuntime({
    hostMethods,
    invokeServerMethod,
    onHubConnected: () => () => {},
  } as never);
  try {
    await Promise.resolve();
    const store = platform.approvalPresentationFor(session)!;
    platform.approvalActivity.update(session, () => ({ approvals: [a], answers: {} }));
    store.mount(session);
    store.review(session, a);
    await store.decide(session, a, 'approve', false, '', 'receipt');
    expect(invokeServerMethod).toHaveBeenCalledWith({
      mount: hostMethods ? { scope: 'host' } : { scope: 'session', sessionId: session },
      service: 'approval',
      method: 'decide',
      input: {
        id: a.id,
        revision: 1,
        decision: 'approve',
        liveReviewId: 'receipt',
        ...(hostMethods ? { sessionId: session } : {}),
      },
    });
  } finally {
    stop();
    platform.approvalActivity.reset();
  }
});
