import { beforeEach, expect, it, vi } from 'vitest';

import type { HomeApproval } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import { askCard } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import { useHomeRequest } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/useHomeRequest';

// The hook keeps one state, one ref and one effect; a slot store stands in for React.
const store: { state?: unknown; ref?: { current: unknown } } = {};
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: () => [
    store.state,
    (next: unknown) => {
      store.state = typeof next === 'function' ? (next as (value: unknown) => unknown)(store.state) : next;
    },
  ],
  useRef: (initial: unknown) => (store.ref ??= { current: initial }),
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: () => void) => effect(),
}));

const item = (id: string, patch: Partial<HomeApproval['card']> = {}): HomeApproval =>
  ({ sessionId: 's1', card: { ...askCard, id, workspaceId: 'w1', ...patch } }) as HomeApproval;
const pending = () => 'pending' as const;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  delete store.state;
  delete store.ref;
});

it('lists only requests this person can answer as needing attention', () => {
  const rows = [
    item('a'),
    item('b', { canDecide: false }),
    item('c', { state: 'running' }),
    item('d', { sessionGone: true }),
  ];
  const home = useHomeRequest(rows, pending, async () => true, false);
  expect(home.attention?.rows.map(({ card }) => card.id)).toEqual(['a']);
  expect(home.approvals.map(({ card }) => card.id)).toEqual(['b', 'c', 'd']);
  expect(useHomeRequest(rows, undefined, async () => true, false)).toEqual({ approvals: rows });
});

it('opens the chosen request only after its session confirms it, then goes back to the list', async () => {
  const rows = [item('a'), item('b')];
  const refresh = vi.fn(async () => true);
  const use = (approvals = rows, unavailable = false) => useHomeRequest(approvals, pending, refresh, unavailable);
  use().attention!.review(rows[1]!);
  expect(use()).toMatchObject({ approvals: [], focus: { status: 'unavailable', loading: true } });
  await settle();
  expect(refresh).toHaveBeenCalledExactlyOnceWith('s1');
  expect(use().approvals.map(({ card }) => card.id)).toEqual(['b']);
  expect(use().focus).toMatchObject({ status: 'pending', loading: false, changed: false });
  expect(use(rows, true).focus).toMatchObject({ status: 'unavailable', changed: false });
  // A newer revision is never shown as the one the person chose.
  const changed = use([item('a'), item('b', { revision: askCard.revision + 1 })]);
  expect(changed).toMatchObject({ approvals: [], focus: { status: 'unavailable', changed: true } });
  use().focus!.back();
  expect(use().focus).toBeUndefined();
});

it('opens exactly the chosen request and revision among several, and says when it changed or is gone', async () => {
  const resolve = (_: string, id: string, ids: readonly string[] = []) =>
    ids.includes(id) ? ('pending' as const) : ('resolved-elsewhere' as const);
  const intent = { sessionId: 's1', requestId: 'b', revision: askCard.revision };
  const use = (rows: HomeApproval[]) => useHomeRequest(rows, resolve, async () => true, false, intent);
  use([item('a'), item('b'), item('c')]);
  await settle();
  expect(use([item('a'), item('b'), item('c')]).approvals.map(({ card }) => card.id)).toEqual(['b']);
  const changed = use([item('a'), item('b', { revision: askCard.revision + 1 })]);
  expect(changed).toMatchObject({ approvals: [], focus: { status: 'unavailable', changed: true } });
  expect(use([item('a'), item('c')])).toMatchObject({ approvals: [], focus: { status: 'resolved-elsewhere' } });
});

it('opens a notification once, and lets the person retry when the computer does not answer', async () => {
  const intent = { sessionId: 's1', requestId: 'a', revision: askCard.revision, workspaceId: 'w1' };
  const consumed = vi.fn();
  const refresh = vi.fn(async () => true).mockRejectedValueOnce(new Error('offline'));
  const use = () => useHomeRequest([item('a')], pending, refresh, false, intent, consumed);
  use();
  await settle();
  expect(use().focus).toMatchObject({ status: 'unavailable', loading: false });
  expect(consumed).toHaveBeenCalledOnce();
  use().focus!.retry();
  await settle();
  expect(use().approvals.map(({ card }) => card.id)).toEqual(['a']);
  expect(consumed).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledTimes(2);
});
