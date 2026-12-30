// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { PluginOnboarding } from '../../src/web/features/plugins/PluginOnboarding';
import { cancelLogin, readLogin } from '../../src/web/lib/authApi';

const mocks = vi.hoisted(() => ({
  flow: {
    id: 'f',
    providerId: 'openai-codex',
    providerName: 'OpenAI Codex',
    type: 'oauth',
    status: 'running',
    events: [],
  },
  settled: vi.fn(),
}));
vi.mock('../../src/web/lib/authApi', async (original) => ({
  ...(await original<object>()),
  listProviders: async () => ({
    providers: [{ id: 'openai-codex', name: 'OpenAI Codex', methods: [{ type: 'oauth', label: 'Sign in' }] }],
  }),
  startLogin: async (providerId: string) => {
    expect(providerId).toBe('openai-codex');
    return { flow: mocks.flow };
  },
  readLogin: vi.fn(),
  cancelLogin: vi.fn(),
}));
vi.mock('../../src/web/lib/pluginRegistry', () => {
  const plugin = {
    pluginId: 'test',
    status: async () => ({ state: 'needs-setup' }),
    component: ({ signIn }: { signIn: (provider: string) => Promise<string> }) =>
      createElement('button', { onClick: () => void signIn('openai-codex').then(mocks.settled) }, 'Sign in'),
  };
  return { pluginOnboarding: () => [plugin] };
});
vi.mock('../../src/web/features/plugins/PluginOnboardingFrame', () => ({
  PluginOnboardingFrame: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock('../../src/web/lib/ToolRendererBoundary', () => ({
  ToolRendererBoundary: ({ children }: { children: (failed: boolean) => React.ReactNode }) => children(false),
}));

it('keeps the plugin login running on both poll and cancel errors', async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  vi.mocked(readLogin).mockResolvedValue({ error: 'Poll unavailable' });
  vi.mocked(cancelLogin).mockResolvedValue({ error: 'Cancel unavailable' });
  const dialog = () => document.querySelector('[data-testid="login-flow"]')!;
  try {
    await act(async () =>
      root.render(
        createElement(PluginOnboarding, {
          pluginId: 'test',
          plugin: { name: 'Test', description: '', icon: 'puzzle' },
          destination: 'Host',
          onClose: vi.fn(),
          onChangeDestination: vi.fn(),
        }),
      ),
    );
    await act(async () => container.querySelector('button')!.click());
    await act(async () => vi.advanceTimersByTimeAsync(1500));
    expect(dialog().getAttribute('data-status')).toBe('running');
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Poll unavailable');
    await act(async () => dialog().querySelector<HTMLButtonElement>('[data-testid="login-flow-cancel"]')!.click());
    expect(dialog().getAttribute('data-status')).toBe('running');
    expect(dialog().querySelector('[role="alert"]')?.textContent).toContain('Cancel unavailable');
    expect(mocks.settled).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
  }
});
