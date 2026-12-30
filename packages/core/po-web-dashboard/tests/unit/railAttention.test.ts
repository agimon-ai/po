// @vitest-environment jsdom
import { useStore } from '@tanstack/react-store';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it } from 'vitest';

import {
  applySessionsSnapshot,
  applySessionUpsert,
  resetSessions,
  sessionsStore,
  useRailEntries,
} from '../../src/web/stores/sessionsStore';
import { useRailAttention } from '../../src/web/stores/useActivityAttention';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const row = (id: string, fields: Record<string, unknown> = {}) => ({
  id,
  name: id,
  cwd: '/',
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  phase: 'idle',
  ...fields,
});

afterEach(() => resetSessions());

it('renders the rail only when a waiting count moves, not for an updatedAt-only session update', async () => {
  applySessionsSnapshot({ sessions: [row('a'), row('b', { pendingApprovalCount: 1 })] });
  let renders = 0;
  let counts!: Map<string, number>;
  function Rail() {
    renders += 1;
    const order = useStore(sessionsStore, (state) => state.order);
    // The rail's own entry reader, so this covers every session subscription it holds.
    useRailEntries();
    counts = useRailAttention(order);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Rail)));
  expect([...counts]).toEqual([
    ['a', 0],
    ['b', 1],
  ]);

  const settled = renders;
  const before = sessionsStore.state.byId;
  await act(async () => applySessionUpsert({ session: row('a', { updatedAt: '2026-01-02T00:00:00Z' }) }));
  expect(sessionsStore.state.byId).not.toBe(before);
  expect(renders).toBe(settled);

  await act(async () =>
    applySessionUpsert({ session: row('a', { updatedAt: '2026-01-02T00:00:00Z', pendingAsks: { review: 2 } }) }),
  );
  expect(counts.get('a')).toBe(2);
  expect(renders).toBe(settled + 1);
  await act(async () => root.unmount());
});

it('ignores session fields that no waiting count reads', async () => {
  applySessionsSnapshot({ sessions: [row('a')] });
  let renders = 0;
  const order = ['a'];
  function Counts() {
    renders += 1;
    useRailAttention(order);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Counts)));
  const settled = renders;
  await act(async () => applySessionUpsert({ session: row('a', { name: 'renamed', phase: 'turn' }) }));
  expect(sessionsStore.state.byId.a?.summary.name).toBe('renamed');
  expect(renders).toBe(settled);
  await act(async () => root.unmount());
});
