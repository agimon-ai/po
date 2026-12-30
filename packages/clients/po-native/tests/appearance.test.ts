import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { BUILTIN_THEMES, NATIVE_THEMES } from '@agimon-ai/po-theme';
import {
  bindSessionProtocol,
  installHostWebPlugins,
  resetWebPlugins,
  sendSessionProtocolFrame,
} from '@agimon-ai/po-web-dashboard/core';
import { afterEach, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  setAdaptiveThemes: vi.fn(),
  setTheme: vi.fn(),
  updateTheme: vi.fn(),
  themeName: 'dark' as string | undefined,
}));
vi.mock('react-native-unistyles', () => ({ UnistylesRuntime: runtime }));
vi.mock('expo-secure-store', () => ({
  getItemAsync: vi.fn(async () => null),
  setItemAsync: vi.fn(async () => undefined),
}));

afterEach(() => resetWebPlugins());

it('paints a plugin theme over its scheme and puts the shipped one back when the person leaves it', async () => {
  const { setAppearance } = await import('../src/app/appearance');
  const dark = BUILTIN_THEMES.find((theme) => theme.scheme === 'dark')!;
  installHostWebPlugins([
    defineWebPlugin({
      id: 'mine',
      host: {
        themes: [{ name: 'aurora', label: 'Aurora', scheme: 'dark', tokens: { ...dark.tokens, bg: '#102030' } }],
      },
    }),
  ]);

  setAppearance('theme:mine-aurora');
  expect(runtime.setAdaptiveThemes).toHaveBeenLastCalledWith(false);
  expect(runtime.setTheme).toHaveBeenLastCalledWith('dark');
  const [scheme, paint] = runtime.updateTheme.mock.calls.at(-1)!;
  expect(scheme).toBe('dark');
  expect(paint().colors.bg).toBe('#102030');

  setAppearance('light');
  const [restored, restore] = runtime.updateTheme.mock.calls.at(-1)!;
  expect(restored).toBe('dark');
  expect(restore()).toBe(NATIVE_THEMES.dark);
  expect(runtime.setTheme).toHaveBeenLastCalledWith('light');
});

it('sends the scheme on screen with each message, read when it is sent', async () => {
  const { loadAppearance } = await import('../src/app/appearance');
  loadAppearance();
  const followUp = vi.fn(async () => undefined);
  const release = bindSessionProtocol('s1', { followUp } as never, vi.fn());
  try {
    sendSessionProtocolFrame('s1', { type: 'follow_up', message: 'one' });
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledTimes(1));
    runtime.themeName = 'light';
    sendSessionProtocolFrame('s1', { type: 'follow_up', message: 'two' });
    await vi.waitFor(() => expect(followUp).toHaveBeenCalledTimes(2));
    expect(followUp).toHaveBeenNthCalledWith(1, expect.objectContaining({ colorScheme: 'dark' }));
    expect(followUp).toHaveBeenNthCalledWith(2, expect.objectContaining({ colorScheme: 'light' }));
  } finally {
    release();
  }
});
