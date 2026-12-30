import { expect, it } from 'vitest';

import type { SessionSummary } from '../../src/types/hub';
import { selectActivityAttention } from '../../src/web/lib/activityAttention';

const summary: SessionSummary = {
  id: 'focused',
  name: 'focused',
  cwd: '/',
  createdAt: '',
  updatedAt: '',
  phase: 'idle',
  phaseSince: '',
  attach: 'attached',
  pendingMessageCount: 0,
  everPrompted: true,
  awaitingInput: true,
  pendingApprovalCount: 2,
  activity: { label: 'failed', attention: true },
};
const source = (name: string, count: number) => ({
  name,
  attentionCountSource: { subscribe: () => () => {}, getSnapshot: (id: string) => (id === 'focused' ? count : 0) },
});

it('counts approvals once, distinct questions once and independent background attention', () => {
  const feedback = source('feedback', 3);
  expect(selectActivityAttention('focused', summary, [source('approval', 2), feedback, feedback])).toEqual({
    waitingCount: 6,
    actionableGroups: ['approval', 'feedback'],
  });
});

it('retains server approvals without visible prompts and ignores a dialog flag alone', () => {
  expect(selectActivityAttention('focused', summary, [source('approval', 0)])).toEqual({
    waitingCount: 3,
    actionableGroups: ['approval'],
  });
  expect(selectActivityAttention('focused', { ...summary, pendingApprovalCount: 0, phase: 'turn' }, [])).toEqual({
    waitingCount: 0,
    actionableGroups: [],
  });
});

it('reads the requested session even before its summary arrives', () => {
  const groups = [source('feedback', 1), source('approval', 1)];
  expect(selectActivityAttention('watched', summary, groups)).toEqual({ waitingCount: 0, actionableGroups: [] });
  expect(selectActivityAttention('focused', undefined, groups).waitingCount).toBe(2);
});

it('counts one per-source ask once across idle, busy, dormant, focused, unfocused and running workflow', () => {
  const base: SessionSummary = {
    ...summary,
    awaitingInput: false,
    pendingApprovalCount: undefined,
    pendingAsks: { review: 1 },
    activity: { label: 'workflow · build', tone: 'running' },
  };
  const focusedGroups = [source('review', 1)];
  const unfocusedGroups = [source('review', 0)];
  for (const variant of [base, { ...base, phase: 'turn' as const }, { ...base, dormant: true }]) {
    expect(selectActivityAttention('focused', variant, focusedGroups)).toEqual({
      waitingCount: 1,
      actionableGroups: ['review'],
    });
    expect(selectActivityAttention('focused', variant, unfocusedGroups)).toEqual({
      waitingCount: 1,
      actionableGroups: ['review'],
    });
    expect(selectActivityAttention('focused', variant, [])).toEqual({
      waitingCount: 1,
      actionableGroups: ['review'],
    });
  }
});
