// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  readCatalog: vi.fn(),
  listProviders: vi.fn(),
  readPresets: vi.fn(),
  readExternalPlugins: vi.fn(),
  readInstall: vi.fn(),
  startInstall: vi.fn(),
  editPreset: vi.fn(),
}));
vi.mock('../src/services/settingsApi', () => api);

import { useSettingsCatalog, usePluginMarketplace } from '../src/screens/usePluginMarketplace';

const layer = {
  id: 'team',
  name: 'Team',
  description: '',
  category: 'productivity',
  icon: 'users',
  publisher: 'Po',
  tier: 'plugin',
  packages: ['@agimon-ai/po-team'],
  installed: true,
  installable: false,
};
const HOST = '0d5b7f9e-3c1a-4b6e-8f2d-1a2b3c4d5e6f';
const sources = {
  panels: [{ id: 'notes-panel', label: 'Notes', pluginId: `${HOST}/notes`, detail: 'Your notes', pluginPage: 'Notes' }],
  installed: [{ id: `${HOST}/notes`, packageName: '@me/notes' }],
};

async function mount<T>(use: () => T): Promise<{ read: () => T; unmount: () => Promise<void> }> {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  let value!: T;
  function View() {
    value = use();
    return null;
  }
  const { createRoot } = await vi.importActual<{
    createRoot: (element: Element) => { render: (node: ReactNode) => void; unmount: () => void };
  }>('react-dom/client');
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(View)));
  return { read: () => value, unmount: () => act(async () => root.unmount()) };
}

function answer(catalog: unknown) {
  vi.clearAllMocks();
  api.readCatalog.mockResolvedValue(catalog);
  api.listProviders.mockResolvedValue({ providers: [] });
  api.readPresets.mockResolvedValue({
    presets: {
      defaultPreset: 'default',
      presets: [{ name: 'default', description: '', layers: [] }],
      alwaysIncluded: [],
      hash: 'hash',
      defaultHash: 'hash',
    },
  });
  api.readExternalPlugins.mockResolvedValue({ external: { domains: [], plugins: [] } });
}

it('lists local plugins apart from the catalog, so presets and installs never see them', async () => {
  answer({ layers: [layer] });
  const page = await mount(() => usePluginMarketplace('host', 'Mac', sources));
  try {
    expect(page.read().entries.map((entry) => entry.id)).toEqual(['team']);
    expect(page.read().localEntries.map((entry) => entry.id)).toEqual(['local:notes']);
  } finally {
    await page.unmount();
  }
});

it('lists none until this computer has answered with its catalog, or when given no local sources', async () => {
  answer({ error: 'offline' });
  const offline = await mount(() => usePluginMarketplace('offline-host', 'Mac', sources));
  try {
    expect(offline.read().localEntries).toEqual([]);
  } finally {
    await offline.unmount();
  }
  answer({ layers: [layer] });
  const bare = await mount(() => usePluginMarketplace('host'));
  try {
    expect(bare.read().localEntries).toEqual([]);
  } finally {
    await bare.unmount();
  }
});

it('never writes for a local plugin, whether it is joined or left', async () => {
  answer({ layers: [layer] });
  const page = await mount(() => usePluginMarketplace('host', 'Mac', sources));
  try {
    const [notes] = page.read().localEntries;
    await act(async () => page.read().join(notes!, ''));
    await act(async () => page.read().join(notes!, 'default'));
    await act(async () => page.read().leave(notes!.id, ['default']));
    expect(api.startInstall).not.toHaveBeenCalled();
    expect(api.editPreset).not.toHaveBeenCalled();
    // The curated layer beside it still joins as before.
    api.startInstall.mockResolvedValue({ operation: { id: 'op', layer: 'team', state: 'succeeded' } });
    await act(async () => page.read().join(page.read().entries[0]!, ''));
    expect(api.startInstall).toHaveBeenCalledOnce();
  } finally {
    await page.unmount();
  }
});

it('reads each computer catalog once for Settings and tries again after a failed read', async () => {
  answer({ error: 'offline' });
  const first = await mount(() => useSettingsCatalog('retry-host'));
  await first.unmount();
  expect(first.read()).toBeUndefined();
  api.readCatalog.mockResolvedValue({ layers: [layer] });
  const second = await mount(() => useSettingsCatalog('retry-host'));
  try {
    expect(second.read()).toEqual({ layers: [layer] });
    const third = await mount(() => useSettingsCatalog('retry-host'));
    await third.unmount();
    expect(api.readCatalog).toHaveBeenCalledTimes(2);
  } finally {
    await second.unmount();
  }
});

it('counts each missing provider once and clears attention after sign-in or a lost catalog read', async () => {
  answer({ layers: [layer], packageTiers: { '@me/notes': 'plugin', '@agimon-ai/po-mcp': 'default' } });
  const group = { signInProvider: 'openai' };
  const local = { ...sources, panels: sources.panels.map((panel) => ({ ...panel, groups: [group, group] })) };
  const page = await mount(() => usePluginMarketplace('attention-host', 'Mac', local, true));
  try {
    expect(page.read().localEntries).toMatchObject([{ id: 'local:notes', attention: 1 }, { id: 'local:mcp' }]);
    expect(api.listProviders).toHaveBeenCalledWith('attention-host');
    const [team] = page.read().entries;
    await act(async () => page.read().join(team!, ''));
    expect(api.startInstall).not.toHaveBeenCalled();
    api.listProviders.mockResolvedValue({ providers: [{ id: 'openai', authenticated: {} }] });
    await act(async () => page.read().reload());
    expect(page.read().localEntries[0]?.attention).toBeUndefined();
    api.listProviders.mockResolvedValue({ providers: [] });
    api.readCatalog.mockResolvedValue({ error: 'offline' });
    await act(async () => page.read().reload());
    expect(page.read().offline).toBe(true);
    expect(page.read().localEntries[0]?.attention).toBeUndefined();
  } finally {
    await page.unmount();
  }
});
