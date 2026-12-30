import { beforeEach, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  effects: [] as (() => void)[],
  list: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock('react', () => ({
  useCallback: (fn: unknown) => fn,
  useEffect: (fn: () => void) => hooks.effects.push(fn),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [hooks.values[index], (value: unknown) => (hooks.values[index] = value)];
  },
}));
vi.mock('@agimon-ai/po-native-components', () => ({}));
vi.mock('../../src/extensions/(frontend)/_components/SessionMcpClientsView.native', () => ({}));
vi.mock('../../src/extensions/(frontend)/_lib/sessionMcpWire', () => ({
  listClients: hooks.list,
  revokeClient: hooks.revoke,
}));

import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';

import { SessionMcpInsertPanel } from '../../src/extensions/(frontend)/_components/SessionMcpInsertPanel.native';

const request = vi.fn();
const props = (overrides: Partial<WebPluginSlotProps>) =>
  ({
    sessionId: 'host/session-1',
    dashboardApi: { key: 'host', workspaceId: 'host/workspace', request },
    ...overrides,
  }) as WebPluginSlotProps;
// [clients, error, busy], in the component's useState order.
const CLIENTS = 0;

function render(overrides: Partial<WebPluginSlotProps> = {}) {
  hooks.cursor = 0;
  hooks.effects = [];
  return SessionMcpInsertPanel(props(overrides)) as { props: { revoke: (client: unknown) => void } } | null;
}

beforeEach(() => {
  hooks.values = [];
  vi.clearAllMocks();
});

it('reads only its own session through the bound transport when the page opens', async () => {
  hooks.list.mockResolvedValue({ clients: [{ clientId: 'a' }] });
  render();
  hooks.effects.forEach((effect) => effect());
  await vi.waitFor(() => expect(hooks.values[CLIENTS]).toEqual([{ clientId: 'a' }]));
  expect(hooks.list).toHaveBeenCalledExactlyOnceWith(request, 'host/workspace', 'host/session-1');
});

it('draws nothing without a session or a host transport', () => {
  expect(render({ sessionId: null })).toBeNull();
  expect(render({ dashboardApi: undefined })).toBeNull();
});

it('revokes in the same session and re-reads the list', async () => {
  hooks.revoke.mockResolvedValue({ ok: true });
  hooks.list.mockResolvedValue({ clients: [] });
  render()!.props.revoke({ clientId: 'a' });
  await vi.waitFor(() => expect(hooks.list).toHaveBeenCalledOnce());
  expect(hooks.revoke).toHaveBeenCalledExactlyOnceWith(request, 'host/workspace', 'host/session-1', 'a');
  expect(hooks.values[CLIENTS]).toEqual([]);
});
