// @vitest-environment jsdom
import { defineWebPlugin, HOST_SLOTS, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

import { Region } from '../../src/web/components/Region';
import {
  activateWebPluginHost,
  installBundledWebPlugins,
  installWebPlugins,
  registeredWebPluginHostIds,
  removeHostWebPlugins,
  resetWebPlugins,
  webPluginRegistryForHost,
} from '../../src/web/lib/pluginRegistry';

const frame =
  (name: string) =>
  ({ children }: WebPluginSlotProps) =>
    createElement('section', { 'data-frame': name }, children);
function Boom(): never {
  throw new Error('broken customisation');
}

async function render(slot: string = HOST_SLOTS.composerRegion): Promise<HTMLElement> {
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () =>
    root.render(createElement(Region, { slot, sessionId: null }, createElement('p', null, 'host'))),
  );
  return container;
}

afterEach(() => {
  resetWebPlugins();
  installBundledWebPlugins([]);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('renders the host part unchanged when nobody wraps it', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  installWebPlugins([]);
  expect((await render()).innerHTML).toBe('<p>host</p>');
});

it('folds wrappers around the host part, first outermost, and drops one that throws', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  installWebPlugins([
    defineWebPlugin({
      id: 'mine',
      fills: [
        { slot: HOST_SLOTS.composerRegion, id: 'inner', order: 2, component: frame('inner') },
        { slot: HOST_SLOTS.composerRegion, id: 'boom', order: 3, component: Boom },
        { slot: HOST_SLOTS.composerRegion, id: 'outer', order: 1, component: frame('outer') },
      ],
    }),
  ]);
  expect((await render()).innerHTML).toBe(
    '<section data-frame="outer"><section data-frame="inner"><p>host</p></section></section>',
  );
});

it('lets a fill replace the host part by leaving its children out', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  installWebPlugins([
    defineWebPlugin({
      id: 'mine',
      fills: [{ slot: HOST_SLOTS.composerRegion, id: 'own', component: () => createElement('p', null, 'mine') }],
    }),
  ]);
  expect((await render()).innerHTML).toBe('<p>mine</p>');
});

it("keeps the app's own bundled fill before pairing and across host changes", async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const seen: (string | null)[] = [];
  const own = ({ children, sessionId }: WebPluginSlotProps) => {
    seen.push(sessionId);
    return createElement('section', { 'data-frame': 'bundled' }, children);
  };
  installBundledWebPlugins([
    defineWebPlugin({
      id: 'identity',
      host: { fills: [{ slot: HOST_SLOTS.onboardingRegion, id: 'account', component: own }] },
    }),
  ]);
  const wrapped = '<section data-frame="bundled"><p>host</p></section>';

  expect(registeredWebPluginHostIds()).toEqual([]);
  expect((await render(HOST_SLOTS.onboardingRegion)).innerHTML).toBe(wrapped);
  expect(seen).toEqual([null]);

  // A host's copy of the same plugin never renders beside or instead of the app's copy.
  const hostId = '6f9619ff-8b86-4011-b42d-00c04fc964ff';
  webPluginRegistryForHost(hostId).installHostWebPlugins([
    defineWebPlugin({
      id: 'identity',
      host: {
        fills: [
          { slot: HOST_SLOTS.onboardingRegion, id: 'account', component: frame('downloaded') },
          { slot: HOST_SLOTS.onboardingRegion, id: 'extra', component: frame('extra') },
        ],
      },
    }),
  ]);
  activateWebPluginHost(hostId);
  expect((await render(HOST_SLOTS.onboardingRegion)).innerHTML).toBe(wrapped);

  removeHostWebPlugins(hostId);
  expect((await render(HOST_SLOTS.onboardingRegion)).innerHTML).toBe(wrapped);
});
