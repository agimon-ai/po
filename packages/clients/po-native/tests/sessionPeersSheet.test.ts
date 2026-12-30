import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  active: true,
  cursor: 0,
  values: [] as unknown[],
  effects: [] as Array<{ deps?: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  appStateListeners: new Set<(next: string) => void>(),
  inventory: {} as Record<string, { canInteract?: boolean }>,
  fetchResponse: vi.fn(),
}));

vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => state.active }));

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.values)) state.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      state.values[index],
      (next: unknown) => {
        state.values[index] = typeof next === 'function' ? next(state.values[index]) : next;
      },
    ];
  },
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = state.cursor++;
    const previous = state.effects[index];
    if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) {
      previous?.cleanup?.();
      state.effects[index] = { deps };
      state.pending.push(() => {
        state.effects[index]!.cleanup = run() || undefined;
      });
    }
  },
}));

vi.mock('react-native', () => ({
  Text: 'text',
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, listener: (next: string) => void) => {
      state.appStateListeners.add(listener);
      return {
        remove: () => {
          state.appStateListeners.delete(listener);
        },
      };
    },
  },
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ relation: { color: 'faint' }, status: { color: 'dim' } }) },
}));

vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, fallback: string, params?: Record<string, string>) =>
    fallback.replace(/\{(\w+)\}/g, (_, k) => params?.[k] ?? `{${k}}`),
}));

vi.mock('@agimon-ai/po-core/web', () => ({
  sessionApiPath: (id: string) => `/api/sessions/${id}`,
}));

vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  splitHostId: (id: string) => {
    const [hostId, localId] = id.split(':');
    return hostId && localId ? { hostId, localId } : undefined;
  },
  qualifyHostId: (hostId: string, localId: string) => `${hostId}:${localId}`,
  sessionsStore: {
    get state() {
      return { byId: state.inventory };
    },
  },
}));

vi.mock('@tanstack/react-store', () => ({
  useStore: (_store: unknown, selector: (s: { byId: typeof state.inventory }) => unknown) =>
    selector({ byId: state.inventory }),
}));

vi.mock('../src/services/apiTransport', () => ({
  apiTransportForHost: () => state.fetchResponse,
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'button',
  EmptyState: 'empty-state',
  ListRow: 'list-row',
  LoadingState: 'loading-state',
  Sheet: 'sheet',
  SheetBody: 'sheet-body',
  SheetClose: 'sheet-close',
  SheetContent: 'sheet-content',
  SheetDescription: 'sheet-description',
  SheetHeader: 'sheet-header',
  SheetTitle: 'sheet-title',
  fontOf: (value: string) => value,
}));

import { type PeerGraph, SessionPeersSheet } from '../src/components/SessionPeersSheet';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  if (typeof element.type === 'function') {
    return elements((element.type as (p: Record<string, unknown>) => unknown)(element.props));
  }
  return [element, ...elements(element.props.children)];
}

function render(props: Parameters<typeof SessionPeersSheet>[0]) {
  state.cursor = 0;
  const tree = SessionPeersSheet(props);
  for (const run of state.pending.splice(0)) run();
  return elements(tree);
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

const baseProps = {
  sessionId: 'studio:self',
  sessionName: 'Build checks',
  context: 'Build · Studio Mac',
  onOpenSession: vi.fn(),
};

beforeEach(() => {
  state.cursor = 0;
  state.values = [];
  state.effects = [];
  state.pending = [];
  state.appStateListeners.clear();
  state.inventory = {
    'studio:rowan': { canInteract: true },
    'studio:billing': { canInteract: false },
  };
  state.fetchResponse.mockReset();
  baseProps.onOpenSession = vi.fn();
});

afterEach(() => {
  for (const eff of state.effects) eff?.cleanup?.();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('renders multiple peer status rows, keeps status visible with long relations, sets three-part label, and shows full note in detail without Open when non-interactive', async () => {
  const now = Date.parse('2026-12-06T12:00:00.000Z');
  const longNote = 'Investigating webhook timeout at https://status.example.internal/incidents/long-unbroken-segment';
  const graph: PeerGraph = {
    nodes: [
      { id: 'peer:self', label: 'Build checks', role: 'peer', sessionId: 'self' },
      {
        id: 'peer:rowan',
        label: 'Rowan with a very long coordinator title for wrapping',
        role: 'peer',
        sessionId: 'rowan',
        status: { busy: true, expiresAt: '2026-12-06T13:00:00.000Z' },
      },
      {
        id: 'peer:billing',
        label: 'Billing',
        role: 'peer',
        sessionId: 'billing',
        status: { busy: true, text: longNote, expiresAt: '2026-12-06T13:00:00.000Z' },
      },
      {
        id: 'peer:blank',
        label: 'Blank',
        role: 'peer',
        sessionId: 'blank',
        status: { text: '   ', expiresAt: '2026-12-06T13:00:00.000Z' },
      },
    ],
    links: [{ source: 'peer:self', target: 'peer:rowan', kinds: ['reports-to'] }],
    layerStatus: { peers: 'included' },
  };
  state.fetchResponse.mockResolvedValue({ ok: true, status: 200, json: async () => graph });

  let nodes = render({ ...baseProps, now });
  const trigger = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Session peers')!;
  (trigger.props.onPress as () => void)();
  nodes = render({ ...baseProps, now });
  await flush();
  nodes = render({ ...baseProps, now });

  const rowanRow = nodes.find(
    (n) =>
      n.type === ('list-row' as unknown) && n.props.title === 'Rowan with a very long coordinator title for wrapping',
  )!;
  expect(rowanRow.props.accessibilityLabel).toBe(
    'Rowan with a very long coordinator title for wrapping, Build checks reports to Rowan with a very long coordinator title for wrapping., Busy',
  );
  const rowanDesc = elements(rowanRow.props.description);
  expect(rowanDesc.some((n) => n.type === ('text' as unknown) && n.props.numberOfLines === 2)).toBe(true);
  expect(
    rowanDesc.some((n) => n.type === ('text' as unknown) && n.props.numberOfLines === 1 && n.props.children === 'Busy'),
  ).toBe(true);

  const blankRow = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Blank')!;
  expect(blankRow.props.accessibilityLabel).toBeUndefined();
  expect(blankRow.props.description).toBe('Reachable local session');

  // Open Billing detail: canInteract is false, so no Open session button, but full status note is shown.
  const billingRow = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Billing')!;
  (billingRow.props.onPress as () => void)();
  nodes = render({ ...baseProps, now });
  const descriptions = nodes.filter((n) => n.type === ('sheet-description' as unknown)).map((n) => n.props.children);
  expect(descriptions).toContain(`Session status: Busy · ${longNote}`);
  expect(nodes.some((n) => n.type === ('button' as unknown) && n.props.children === 'Open session')).toBe(false);
  expect(nodes.some((n) => n.type === ('button' as unknown) && n.props.children === 'Back to peers')).toBe(true);
});

it('handles staggered expiries, far-future timer cap, fixed now, and AppState resume', async () => {
  vi.useFakeTimers();
  const base = Date.parse('2026-12-06T12:00:00.000Z');
  vi.setSystemTime(base);
  const graph: PeerGraph = {
    nodes: [
      { id: 'peer:self', label: 'Build checks', role: 'peer', sessionId: 'self' },
      {
        id: 'peer:first',
        label: 'First',
        role: 'peer',
        sessionId: 'first',
        status: { busy: true, expiresAt: new Date(base + 5_000).toISOString() },
      },
      {
        id: 'peer:second',
        label: 'Second',
        role: 'peer',
        sessionId: 'second',
        status: { text: 'Second note', expiresAt: new Date(base + 15_000).toISOString() },
      },
      {
        id: 'peer:far',
        label: 'Far',
        role: 'peer',
        sessionId: 'far',
        status: { busy: true, expiresAt: '2099-01-01T00:00:00.000Z' },
      },
    ],
    links: [],
    layerStatus: { peers: 'included' },
  };
  state.fetchResponse.mockResolvedValue({ ok: true, status: 200, json: async () => graph });

  // Fixed `now` registers no timer and no AppState listener.
  const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
  let nodes = render({ ...baseProps, now: base });
  const trigger = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Session peers')!;
  (trigger.props.onPress as () => void)();
  nodes = render({ ...baseProps, now: base });
  await flush();
  nodes = render({ ...baseProps, now: base });
  expect(setTimeoutSpy).not.toHaveBeenCalled();
  expect(state.appStateListeners.size).toBe(0);

  // Switch to live clock: timer arms for first expiry (5s) and AppState listener is registered.
  nodes = render(baseProps);
  expect(state.appStateListeners.size).toBe(1);
  state.active = false;
  render(baseProps);
  expect(vi.getTimerCount()).toBe(0);
  expect(state.appStateListeners.size).toBe(0);
  state.active = true;
  render(baseProps);
  vi.advanceTimersByTime(5_000);
  nodes = render(baseProps);
  const firstRow = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'First')!;
  const secondRow = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Second')!;
  expect(firstRow.props.accessibilityLabel).toBeUndefined();
  expect(secondRow.props.accessibilityLabel).toBe('Second, Reachable local session, Second note');

  // AppState 'active' resume past +15s clears Second without waiting for timer.
  for (const listener of state.appStateListeners) listener('background');
  expect(vi.getTimerCount()).toBe(0);
  vi.setSystemTime(base + 20_000);
  for (const listener of state.appStateListeners) listener('active');
  nodes = render(baseProps);
  expect(
    nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Second')!.props.accessibilityLabel,
  ).toBeUndefined();

  // Only Far remains: timer delay is capped at 2_147_483_647 ms.
  expect(setTimeoutSpy.mock.calls.some(([, delay]) => delay === 2_147_483_647)).toBe(true);
});

it('keeps unavailable, error, empty, and populated-without-status states distinct', async () => {
  const openAndFetch = async (response: unknown) => {
    state.cursor = 0;
    state.values = [];
    state.effects = [];
    state.pending = [];
    state.fetchResponse.mockResolvedValue(response);
    let nodes = render({ ...baseProps, now: Date.parse('2026-12-06T12:00:00.000Z') });
    const trigger = nodes.find((n) => n.type === ('list-row' as unknown) && n.props.title === 'Session peers')!;
    (trigger.props.onPress as () => void)();
    nodes = render({ ...baseProps, now: Date.parse('2026-12-06T12:00:00.000Z') });
    await flush();
    return render({ ...baseProps, now: Date.parse('2026-12-06T12:00:00.000Z') });
  };

  const unavailableNodes = await openAndFetch({ ok: false, status: 404 });
  expect(
    unavailableNodes.some(
      (n) => n.type === ('empty-state' as unknown) && n.props.title === 'Peer information unavailable',
    ),
  ).toBe(true);

  const errorNodes = await openAndFetch({ ok: false, status: 500 });
  expect(errorNodes.some((n) => n.type === ('empty-state' as unknown) && n.props.tone === 'error')).toBe(true);

  const emptyNodes = await openAndFetch({
    ok: true,
    status: 200,
    json: async () => ({
      nodes: [{ id: 'peer:self', label: 'Build checks', role: 'peer', sessionId: 'self' }],
      links: [],
      layerStatus: { peers: 'included' },
    }),
  });
  expect(
    emptyNodes.some((n) => n.type === ('empty-state' as unknown) && n.props.title === 'No other reachable peers'),
  ).toBe(true);

  const populatedNoStatusNodes = await openAndFetch({
    ok: true,
    status: 200,
    json: async () => ({
      nodes: [
        { id: 'peer:self', label: 'Build checks', role: 'peer', sessionId: 'self' },
        { id: 'peer:docs', label: 'Docs', role: 'peer', sessionId: 'docs' },
      ],
      links: [],
      layerStatus: { peers: 'included' },
    }),
  });
  expect(populatedNoStatusNodes.some((n) => n.type === ('empty-state' as unknown))).toBe(false);
  expect(populatedNoStatusNodes.some((n) => n.type === ('list-row' as unknown) && n.props.title === 'Docs')).toBe(true);
});
