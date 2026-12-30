import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { afterEach, expect, it, vi } from 'vitest';

import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { activateInWindow } from '../../src/web/stores/sessionStore';
import { dockTabFor, uiStore } from '../../src/web/stores/uiStore';

const install = (activate?: (sessionId: string) => Promise<boolean>) =>
  installWebPlugins([
    defineWebPlugin({
      id: 'voice',
      modes: [{ name: 'voice', modeId: 'voice-auto', keys: 'v e', ...(activate ? { activate } : {}) }],
    }),
  ]);

afterEach(() => resetWebPlugins());

it('starts a mode in this window and shows its activity', async () => {
  const activate = vi.fn(async () => true);
  install(activate);
  await expect(activateInWindow('voice-auto', 's')).resolves.toBe(true);
  expect(activate).toHaveBeenCalledWith('s');
  expect(dockTabFor(uiStore.state, 's')).toBe('activity');
});

it('leaves the mode to the server when its package declines, fails or offers nothing', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  install(async () => false);
  await expect(activateInWindow('voice-auto', 's')).resolves.toBe(false);
  resetWebPlugins();
  install(async () => Promise.reject(new Error('offline')));
  await expect(activateInWindow('voice-auto', 's')).resolves.toBe(false);
  resetWebPlugins();
  install();
  await expect(activateInWindow('voice-auto', 's')).resolves.toBe(false);
  warn.mockRestore();
});
