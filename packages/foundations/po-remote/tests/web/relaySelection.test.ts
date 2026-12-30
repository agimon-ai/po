import { expect, it } from 'vitest';

import {
  additions,
  emptyScope,
  selectSessions,
  startReview,
} from '../../src/extensions/(frontend)/_lib/relaySelection';

const review = {
  account: 'a',
  team: 't',
  computer: 'c',
  workspaces: [
    ['launch', 8],
    ['engineering', 14],
    ['personal', 9],
    ['clients', 6],
  ].map(([name, count]) => ({
    workspaceId: String(name),
    name: String(name),
    sessions: Array.from({ length: Number(count) }, (_, i) => ({ sessionId: String(i), title: 'session' })),
  })),
};
it('selects concrete workspace pairs, excluding one of 37 without altering the previous grant', () => {
  const selected = review.workspaces.slice(0, 2).reduce(
    (scope, w) =>
      selectSessions(
        scope,
        w.workspaceId,
        w.sessions.map((s) => s.sessionId),
      ),
    emptyScope,
  );
  const edited = selectSessions({ ...selected, view: true }, 'launch', selected.workspaces[0].sessionIds.slice(1));
  expect(edited.workspaces.flatMap((w) => w.sessionIds)).toHaveLength(21);
  expect(additions(selected, edited)).toEqual({
    actions: [],
    workspaces: [{ workspaceId: 'launch', sessionIds: ['0'] }],
  });
  expect(additions(edited, selected)).toEqual({ actions: ['view'], workspaces: [] });
  expect(emptyScope.workspaces).toHaveLength(0);
  expect(selectSessions(edited, 'launch', []).workspaces).toEqual([selected.workspaces[1]]);
});
it('never infers new sessions and reports removals of missing sessions', () => {
  const saved = selectSessions(emptyScope, 'launch', ['1', 'gone']);
  const edited = startReview(saved, review);
  expect(edited.workspaces).toEqual([{ workspaceId: 'launch', sessionIds: ['1'] }]);
  expect(additions(saved, edited).workspaces).toEqual([{ workspaceId: 'launch', sessionIds: ['gone'] }]);
});
