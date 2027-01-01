// @vitest-environment jsdom
import { parseHomeTabsSnapshot, type HomeTabsSnapshot } from '@agimon-ai/po-core/sessionProtocol';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  invoke: vi.fn(),
  connected: new Set<(hostId: string | undefined, connected: boolean) => void>(),
}));
vi.mock('../../src/web/lib/transport', () => ({
  invokeServerMethod: (...args: unknown[]) => state.invoke('local', ...args),
  transportForHost: (id: string) => ({ invokeServerMethod: (...args: unknown[]) => state.invoke(id, ...args) }),
  onHostConnected: () => () => undefined,
}));
vi.mock('../../src/web/lib/protocolHubSocket', () => ({
  subscribeHubAccessOwnerChange: () => () => undefined,
  subscribeHubConnection: (listener: (hostId: string | undefined, connected: boolean) => void) => {
    state.connected.add(listener);
    return () => state.connected.delete(listener);
  },
}));

import { HomeTabWidgets } from '../../src/web/components/HomeTabWidgets';
import { HOME_TODAY_TAB, homeGridTab, homePluginTabs, homeTabEntries } from '../../src/web/lib/homeTabs';
import { qualifyHostId } from '../../src/web/lib/hostIdentity';
import { useHomeTabs } from '../../src/web/stores/useHomeTabs';

const widget = {
  id: 'left',
  title: 'Still to do',
  column: 'main',
  updatedAt: 1,
  updatedBy: 'Polo',
  content: { type: 'list', rows: [{ title: 'Release notes', detail: 'Needs a final read' }] },
};
const tab = (title: string, widgets: unknown[] = [widget]) => ({
  id: 'launch',
  title,
  requestedBy: 'person',
  widgets,
});
const snapshot = (title = 'Launch') =>
  parseHomeTabsSnapshot({ coverage: 'ready', tabs: [tab(title)] }) as HomeTabsSnapshot;

afterEach(() => {
  state.invoke.mockReset();
  state.connected.clear();
});

describe('parseHomeTabsSnapshot', () => {
  it('keeps a tab and drops only a widget kind this client does not know', () => {
    const unknown = { ...widget, id: 'map', content: { type: 'map' } };
    const parsed = parseHomeTabsSnapshot({ coverage: 'ready', tabs: [tab('Launch', [unknown, widget])] });
    expect(parsed?.tabs[0]?.widgets.map(({ id }) => id)).toEqual(['left']);
  });
  it('refuses a reply that is not a snapshot', () => {
    expect(parseHomeTabsSnapshot(undefined)).toBeNull();
    expect(parseHomeTabsSnapshot({ coverage: 'ready', tabs: [{}] })).toBeNull();
  });
});

describe('homeTabEntries', () => {
  const hosts = [
    { id: 'local', name: 'This Mac' },
    { id: 'studio', name: 'Studio' },
  ];
  it('is absent until a computer can serve tabs', () => {
    expect(homeTabEntries(hosts, {})).toBeUndefined();
    expect(homeTabEntries(hosts, { local: { coverage: 'unavailable', tabs: [] } })).toBeUndefined();
    expect(homeTabEntries(hosts, { local: { coverage: 'ready', tabs: [] } })).toEqual([]);
  });
  it('names the computer only when two of them have tabs', () => {
    expect(homeTabEntries(hosts, { local: snapshot() })?.map(({ label }) => label)).toEqual(['Launch']);
    const both = homeTabEntries(hosts, { local: snapshot(), studio: snapshot() })!;
    expect(both.map(({ label }) => label)).toEqual(['Launch · This Mac', 'Launch · Studio']);
    expect(new Set(both.map(({ key }) => key)).size).toBe(2);
  });
});

describe('plugin tabs', () => {
  const data = { version: 1, title: 'Team' };
  it('shares one tab between computers and sorts by order', () => {
    const tabs = homePluginTabs([
      { pluginId: 'people', id: 'team', order: 20, data },
      { pluginId: qualifyHostId('22222222-2222-4222-8222-222222222222', 'people'), id: 'team', order: 20, data },
      { pluginId: 'work', id: 'plan', order: 10, data: { version: 1, title: 'Plan' } },
      { pluginId: 'broken', id: 'bad', data: { version: 1, title: ' ' } },
    ]);
    expect(tabs.map(({ key }) => key)).toEqual(['plugin:work.plan', 'plugin:people.team']);
  });
  it('rests a tile on Today unless its tab is installed', () => {
    const tabs = homePluginTabs([{ pluginId: 'people', id: 'team', data }]);
    const at = (tab?: string) => homeGridTab({ version: 1, title: 'Tile', ...(tab ? { tab } : {}) }, tabs);
    expect(at('people.team')).toBe('plugin:people.team');
    expect(at('people.gone')).toBe(HOME_TODAY_TAB);
    expect(at()).toBe(HOME_TODAY_TAB);
  });
});

it('draws assistant text as text and says who filled the widget', () => {
  const hostile = { ...widget, content: { type: 'text', text: '<img src=x onerror=alert(1)>' } };
  const parsed = parseHomeTabsSnapshot({ coverage: 'ready', tabs: [tab('Launch', [hostile])] })!;
  const markup = renderToStaticMarkup(createElement(HomeTabWidgets, { tab: parsed.tabs[0]! }));
  expect(markup).not.toContain('<img');
  expect(markup).toContain('Updated by Polo,');
});

it('reads again on reconnect and keeps the last tabs when that read fails', async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let latest: Readonly<Record<string, HomeTabsSnapshot>> = {};
  function Probe() {
    latest = useHomeTabs(['local', 'studio']);
    return null;
  }
  state.invoke.mockImplementation((id: string) => Promise.resolve(snapshot(id)));
  const mounted = createRoot(document.createElement('div'));
  await act(async () => mounted.render(createElement(Probe)));
  expect(latest.local?.tabs[0]?.title).toBe('local');
  expect(latest.studio?.tabs[0]?.title).toBe('studio');

  state.invoke.mockRejectedValueOnce(new Error('away'));
  await act(async () => {
    for (const listener of state.connected) listener('studio', true);
  });
  expect(latest.studio?.tabs[0]?.title).toBe('studio');

  state.invoke.mockResolvedValueOnce(snapshot('Renamed'));
  await act(async () => {
    for (const listener of state.connected) listener('studio', true);
  });
  expect(latest.studio?.tabs[0]?.title).toBe('Renamed');
  expect(state.invoke).toHaveBeenCalledTimes(4);
  await act(async () => mounted.unmount());
  expect(state.connected.size).toBe(0);
});
