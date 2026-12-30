// @vitest-environment jsdom
import { SurfaceActivityContext } from '@agimon-ai/po-native-components/surfaceActivity';
import type { InstallOperation } from '@agimon-ai/po-web-dashboard/types';
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  readCatalog: vi.fn(),
  readPresets: vi.fn(),
  readExternalPlugins: vi.fn(),
  readInstall: vi.fn(),
  startInstall: vi.fn(),
  editPreset: vi.fn(),
}));
vi.mock('../src/services/settingsApi', () => api);

import { usePluginMarketplace } from '../src/screens/usePluginMarketplace';

it.each(['succeeded', 'failed', 'cancelled', 'installing'] as const)(
  'polls only visible running activations and reloads on settlement (%s)',
  async (state) => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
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
    api.readCatalog.mockResolvedValue({ layers: [layer] });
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
    const operation: InstallOperation = {
      id: 'activation',
      layer: 'team',
      state,
      membershipCommitted: state === 'succeeded',
      ...(state === 'failed' ? { conflict: true } : {}),
    };
    api.startInstall.mockResolvedValue({ operation });
    let model!: ReturnType<typeof usePluginMarketplace>;
    function View() {
      model = usePluginMarketplace('host');
      return null;
    }
    const { createRoot } = await vi.importActual<{
      createRoot: (element: Element) => { render: (node: ReactNode) => void; unmount: () => void };
    }>('react-dom/client');
    const root = createRoot(document.createElement('div'));
    try {
      const render = (value: boolean) =>
        act(async () => root.render(createElement(SurfaceActivityContext.Provider, { value }, createElement(View))));
      await render(true);
      await act(async () => model.join(model.entries[0]!, ''));
      expect(api.startInstall).toHaveBeenCalledWith(
        { layer: 'team', scope: 'host', name: '', expectedHash: 'hash' },
        'host',
      );
      if (state === 'installing') {
        let finish!: (value: unknown) => void;
        api.readInstall.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        await act(async () => vi.advanceTimersByTimeAsync(4500));
        expect(api.readInstall).toHaveBeenCalledTimes(1);
        await render(false);
        await act(async () => {
          finish({ operation: { ...operation, state: 'succeeded' } });
          await vi.advanceTimersByTimeAsync(4500);
        });
        expect(api.readInstall).toHaveBeenCalledTimes(1);
        expect(api.readPresets).toHaveBeenCalledTimes(1);
        expect(model.justTurnedOn).toBeUndefined();
        api.readInstall.mockResolvedValueOnce({ operation: { ...operation, state: 'succeeded' } });
        await render(true);
        await act(async () => vi.advanceTimersByTimeAsync(1500));
        expect(model.justTurnedOn?.id).toBe('team');
        expect(api.readPresets).toHaveBeenCalledTimes(2);
        await act(async () => vi.advanceTimersByTimeAsync(4500));
        expect(api.readInstall).toHaveBeenCalledTimes(2);
        return;
      }
      expect(api.readPresets).toHaveBeenCalledTimes(2);
      expect(model.justTurnedOn?.id).toBe(state === 'succeeded' ? 'team' : undefined);
      expect(model.conflict).toBe(state === 'failed');
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(api.readInstall).not.toHaveBeenCalled();
    } finally {
      await act(async () => root.unmount());
      vi.useRealTimers();
    }
  },
);
