import { isValidElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  values: [] as unknown[],
  cursor: 0,
  effects: [] as Array<() => unknown>,
  byId: {} as Record<string, object>,
  send: vi.fn(),
  list: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const i = state.cursor++;
    if (!(i in state.values)) state.values[i] = initial;
    return [
      state.values[i],
      (value: unknown) => {
        state.values[i] = value;
      },
    ];
  },
  useRef: (current: unknown) => ({ current }),
  useEffect: (effect: () => unknown) => state.effects.push(effect),
}));
vi.mock('@agimon-ai/po-core/native', async (original) => {
  const core = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...core, useT: () => core.t };
});
vi.mock('@agimon-ai/po-native-components', () => ({ Button: 'button', Input: 'input' }));
vi.mock('../src/screens/SettingsScreen', () => ({ Group: 'group', NavRow: 'nav', Row: 'row', SectionPage: 'page' }));
vi.mock('../src/app/cloudRuntime', () => ({ cloudApiSend: () => state.send, refreshCloudComputers: state.list }));
vi.mock('@tanstack/react-store', () => ({
  useStore: (store: unknown, select: (s: unknown) => unknown) => select(store),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({
  sessionsStore: state,
  workspacesStore: { byId: { 'a/launch': { name: 'Launch' }, 'a/eng': { name: 'Engineering' } } },
  splitHostId: (id: string) => ({ hostId: id.split('/')[0] }),
}));
vi.mock('../src/services/accountClient', () => ({}));
import { HostPicker, SelectedSessions } from '../src/app/SharedAccessRoutes';
import { ConnectionEnded } from '../src/screens/ScopedAccess';
import type { CloudHostRecord } from '../src/services/cloudHosts';

const cloud: CloudHostRecord = {
  kind: 'cloud',
  id: 'org',
  label: 'Org',
  origin: 'https://cloud.example',
  person: { issuer: 'https://cloud.example', subject: 'user' },
  networkId: 'org',
};
const host: CloudHostRecord = {
  ...cloud,
  id: 'a',
  label: 'Studio Mac',
  computer: {
    hostId: 'relay',
    generation: 1,
    protocolVersion: 1,
    publicKey: 'pk',
    grantEpoch: '1',
    state: 'online',
    authorizedCount: 21,
  },
};
function nodes(node: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(node)) return node.flatMap(nodes);
  if (!isValidElement<Record<string, unknown>>(node)) return [];
  if (typeof node.type === 'function') return nodes((node.type as (props: object) => unknown)(node.props));
  return [node.props, ...nodes(node.props.children)];
}
async function mount(render: () => unknown) {
  render();
  for (const effect of state.effects.splice(0)) effect();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  state.cursor = 0;
  return nodes(render());
}
beforeEach(() => {
  state.values = [];
  state.cursor = 0;
  state.effects = [];
  state.byId = {};
  vi.clearAllMocks();
});
it('offers only an online scoped computer and the separate team workspace', async () => {
  state.list.mockResolvedValueOnce([
    host,
    ...['offline', 'linked_off', 'host_stopped', 'incompatible'].map((status) => ({
      ...host,
      id: status,
      label: status,
      computer: { ...host.computer, state: status },
    })),
  ]);
  const onSelect = vi.fn();
  const rows = await mount(() => HostPicker({ cloud, team: 'Team', onSelect }));
  expect(rows.filter((row) => row.title && row.onPress).map((row) => row.title)).toEqual(['Team', 'Studio Mac']);
  expect(rows.find((row) => row.title === 'Studio Mac')?.value).toContain('21');
  expect(onSelect).not.toHaveBeenCalled();
});
it('searches the selected host only, without approval previews when not allowed', async () => {
  for (let i = 0; i < 37; i++)
    state.byId[(i < 21 ? 'a/' : 'b/') + i] = {
      summary: {
        name: i < 21 ? 'Selected ' + i : 'Partner pricing',
        workspaceId: i < 7 ? 'a/launch' : 'a/eng',
        pendingApprovalCount: 1,
      },
    };
  state.send.mockResolvedValueOnce(Response.json({ view: true, send: false, start: false, reviewApprovals: false }));
  const render = () =>
    SelectedSessions({
      host,
      connected: true,
      permissions: false,
      onOpen: vi.fn(),
      onDisconnect: vi.fn(),
      onPermissions: vi.fn(),
    });
  const rows = await mount(render);
  expect(rows.filter((row) => row.title)).toHaveLength(21);
  expect(rows.filter((row) => row.label).map((row) => row.label)).toEqual(['Launch · 7', 'Engineering · 14']);
  expect(rows.some((row) => row.value === 'Ready for review')).toBe(false);
  (rows.find((row) => row.onChangeText)!.onChangeText as (input: string) => void)('partner');
  state.cursor = 0;
  expect(
    nodes(render())
      .filter((row) => row.title)
      .map((row) => row.title),
  ).toEqual(['No matching sessions']);
});
it('does not reuse the session list for a malformed permission response or a terminal screen', async () => {
  state.byId['a/private'] = { summary: { workspaceId: 'a/launch', name: 'Stale' } };
  state.send.mockResolvedValueOnce(Response.json({ view: true, send: 'yes' }));
  const rows = await mount(() =>
    SelectedSessions({
      host,
      connected: true,
      permissions: true,
      onOpen: vi.fn(),
      onDisconnect: vi.fn(),
      onPermissions: vi.fn(),
    }),
  );
  expect(rows.some((row) => row.title === 'Stale' || row.children === 'Disconnect this phone')).toBe(false);
  const onChoose = vi.fn();
  const ended = nodes(ConnectionEnded({ onChoose }));
  expect(ended[0]?.lede).toBe('Connection ended');
  expect(onChoose).not.toHaveBeenCalled();
  (ended.find((row) => row.onPress)!.onPress as () => void)();
  expect(onChoose).toHaveBeenCalledOnce();
});
