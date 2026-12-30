import { expect, it } from 'vitest';

import { attentionTotals, classifyAttention } from '../../src/extensions/(frontend)/template/_domain/attention';
import { assignFloor, restoreDrawer } from '../../src/extensions/(frontend)/template/_domain/floor';

it.each([0, 1, 5, 8, 9, 100])('keeps eight stable stations and accounts for all %i sessions', (count) => {
  const ids = Array.from({ length: count }, (_, index) => 'session-' + index);
  const first = assignFloor(ids, [], ids);
  expect(first.desks).toHaveLength(8);
  expect(first.desks.filter(Boolean)).toEqual(ids.slice(0, 8));
  expect(first.overflow).toEqual(ids.slice(8));
  const reordered = [...ids].reverse();
  const next = assignFloor(reordered, first.desks, reordered);
  expect(next.desks).toEqual(first.desks);
  expect(next.overflow).toEqual(ids.slice(8).reverse());
  expect([...next.digits.keys()]).toEqual(reordered.slice(0, 9));
});
it('settles children and steps without inventing global shortcuts or reshuffling survivors', () => {
  const order = ['Po', 'Moth', 'Tuck', 'Kira', 'Vex', 'Bram', 'Tuck-sub', 'CI-step', 'Milo', 'Sora'];
  const rail = order.filter((id) => id !== 'CI-step');
  const floor = assignFloor(order, [], rail);
  expect(floor.desks).toEqual(order.slice(0, 8));
  expect(floor.overflow).toEqual(['Milo', 'Sora']);
  expect(floor.digits.has('CI-step')).toBe(false);
  expect(floor.digits.get('Milo')).toBe(8);
  expect(floor.digits.get('Sora')).toBe(9);
  const next = assignFloor(order.slice(1), floor.desks, ['remote', ...rail.slice(1)]);
  expect(next.desks).toEqual(['Milo', ...order.slice(1, 8)]);
  expect(next.overflow).toEqual(['Sora']);
  expect(next.digits.get('remote')).toBe(1);
});
it('restores the checkpoint even if the trigger disappeared', () => {
  const checkpoint = { route: '/workspace/B', scrollTop: 310, triggerId: 'approve' };
  for (const exists of [true, false])
    expect(restoreDrawer(checkpoint, new Set(exists ? ['approve'] : []), 'roster')).toEqual({
      route: checkpoint.route,
      scrollTop: 310,
      focusId: exists ? 'approve' : 'roster',
    });
});
const base = { sessionId: 'A', activeId: 'B', attach: 'attached', canInteract: true, summary: { phase: 'idle' } };
const failed = { ...base.summary, activity: { tone: 'failed', attention: true } };
it('counts requests separately from failures and cached sessions', () => {
  const cards = [
    classifyAttention({ ...base, summary: failed }),
    classifyAttention({ ...base, summary: { ...failed, pendingApprovalCount: 1 } }),
    classifyAttention({
      ...base,
      summary: { ...base.summary, pendingApprovalCount: 2 },
      contributedCounts: new Map([['approval', 1]]),
    }),
    classifyAttention({ ...base, attach: 'offline', contributedCounts: new Map([['approval', 1]]) }),
  ];
  expect(cards.map((card) => card.waiting)).toEqual([0, 1, 2, 1]);
  expect(attentionTotals(cards)).toEqual({ waiting: 4, failed: 2, offline: 1 });
  expect(cards[3]?.groups.get('approval')).toBe(1);
});
it('keeps dialog, feedback and residual questions distinct', () => {
  const input = {
    ...base,
    activeId: 'A',
    dialog: { method: 'select' },
    contributedCounts: new Map([['feedback', 1]]),
    summary: { ...base.summary, awaitingInput: true },
  };
  expect(classifyAttention(input).waiting).toBe(2);
  for (const override of [
    { activeId: 'B' },
    { canInteract: false },
    { dialog: { method: 'select', menuClaimed: true } },
    { dialog: { method: 'input', toolClaimed: true } },
  ])
    expect(classifyAttention({ ...input, ...override }).waiting).toBe(1);
  const background = {
    ...base,
    summary: { ...input.summary, activity: { attention: true } },
    contributedCounts: new Map([['other', 3]]),
  };
  expect(classifyAttention(background)).toMatchObject({ residualWaitingCount: 2, waiting: 5 });
  expect(classifyAttention({ ...background, summary: { ...background.summary, dormant: true } }).waiting).toBe(3);
  expect(classifyAttention({ ...background, attach: 'refused' })).toMatchObject({ waiting: 0, failed: true });
  expect(classifyAttention({ ...background, restarting: true }).waiting).toBe(0);
});
