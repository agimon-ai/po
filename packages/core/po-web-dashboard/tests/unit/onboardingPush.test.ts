// @vitest-environment jsdom
import { setHubRevisions } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import type { LoginFlowSnapshot, ProviderAuthSummary } from '../../src/types/auth';
import { OnboardingFlow } from '../../src/web/features/onboarding/OnboardingFlow';
import { listProviders, readLogin } from '../../src/web/lib/authApi';

const api = vi.hoisted(() => {
  const flow: LoginFlowSnapshot = {
    id: 'login',
    providerId: 'test',
    providerName: 'Test',
    type: 'oauth',
    status: 'running',
    events: [],
  };
  const providers: ProviderAuthSummary[] = [
    { id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Sign in' }] },
  ];
  return {
    navigate: vi.fn(),
    openCloud: undefined as (() => void) | undefined,
    answerLogin: vi.fn(),
    cancelLogin: vi.fn(),
    readLogin: vi.fn(async () => ({ flow })),
    startLogin: vi.fn(async () => ({ flow })),
    listProviders: vi.fn(async () => ({ providers })),
    useStartPo: vi.fn<() => { start: ReturnType<typeof vi.fn>; failed?: { id: string; error: string } }>(() => ({
      start: vi.fn(),
    })),
  };
});
vi.mock('@agimon-ai/po-core/web', async () => ({
  ...(await vi.importActual<object>('../../../../../packages/core/po-core/src/web/services/hubRevisions/index.ts')),
  ...(await vi.importActual<object>('../../../po-core/src/web/services/i18n/index.ts')),
}));
vi.mock(import('../../src/web/lib/authApi'), async (importOriginal) => ({ ...(await importOriginal()), ...api }));
vi.mock('../../src/web/stores/sessionsStore', () => ({ sessionsStore: {} }));
vi.mock('../../src/web/stores/workspacesStore', () => ({ workspacesStore: {} }));
vi.mock('../../src/web/components/LoginFlowDialog', () => ({
  LoginFlowDialog: ({
    busy,
    statusError,
    onAnswer,
  }: {
    busy: boolean;
    statusError?: string;
    onAnswer: (id: string, text: string) => void;
  }) =>
    createElement(
      'div',
      {},
      createElement(
        'button',
        { 'data-testid': 'answer', disabled: busy, onClick: () => onAnswer('p', 'code') },
        'Answer',
      ),
      createElement('span', { 'data-testid': 'dialog-error' }, statusError),
    ),
}));
vi.mock('../../src/web/stores/sessionStore', () => ({}));
vi.mock('../../src/web/stores/fileLinkModesStore', () => ({}));
vi.mock('../../src/web/stores/localeStore', () => ({ availableLocales: () => [], selectLocale: vi.fn() }));
vi.mock('../../src/web/stores/useWebPluginRegistry', () => ({ useWebPluginRegistry: () => 0 }));
vi.mock('../../src/web/features/onboarding/LanguagePicker', () => ({ LanguagePicker: () => null }));
vi.mock('../../src/web/features/onboarding/HostedOnboarding', () => ({}));
vi.mock('@tanstack/react-store', () => ({
  useStore: (_store: unknown, select: (state: unknown) => unknown) =>
    select({
      updateRequired: false,
      hydrated: true,
      order: ['workspace'],
      checked: true,
      status: { signedIn: !!api.openCloud },
      openAccount: api.openCloud,
    }),
}));
vi.mock('@tanstack/react-router', () => ({ useNavigate: () => api.navigate }));
vi.mock('../../src/web/stores/firstRunStore', () => ({ useStartPo: () => api.useStartPo() }));
vi.mock('../../src/web/features/onboarding/OnboardingSteps', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  connectsWithKey: () => false,
  OnboardingModelStep: ({ onConnect, onSkip }: { onConnect: () => void; onSkip?: () => void }) =>
    createElement(
      'div',
      {},
      createElement('button', { onClick: onConnect }, 'Connect'),
      onSkip && createElement('button', { onClick: onSkip }, 'Skip for now'),
    ),
}));

it('shows the model check while providers are pending', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  api.listProviders.mockReturnValueOnce(new Promise(() => {}));
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    expect(container.innerHTML).toContain('Checking model connections');
  } finally {
    await act(async () => root.unmount());
  }
});

it('fetches the onboarding login on pushed providers revisions, not elapsed time', async () => {
  vi.useFakeTimers();
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    await act(async () => container.querySelector('button')!.click());
    expect(api.readLogin).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(api.readLogin).toHaveBeenCalledTimes(1);
    await act(async () => setHubRevisions('onboarding-test', { 'host:providers': 1 }));
    expect(api.readLogin).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => root.unmount());
    setHubRevisions('onboarding-test', {});
    vi.useRealTimers();
  }
});

it('offers a Settings > Providers action when starting a Po fails with no model configured', async () => {
  api.navigate.mockReset();
  api.useStartPo.mockReturnValue({
    start: vi.fn(),
    failed: {
      id: 'po',
      error: 'No model is configured, so the session cannot start. Connect a provider in Settings > Providers.',
    },
  });
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    const buttons = [...container.querySelectorAll('button')];
    const openProviders = buttons.find((button) => button.textContent?.includes('Open Settings > Providers'));
    expect(openProviders).toBeDefined();
    await act(async () => openProviders!.click());
    expect(api.navigate).toHaveBeenCalledWith({ to: '/settings/$section', params: { section: 'providers' } });
  } finally {
    await act(async () => root.unmount());
    api.useStartPo.mockReturnValue({ start: vi.fn() });
  }
});

it('offers model-only retry and separates skipping when provider status is unknown', async () => {
  const start = vi.fn();
  api.useStartPo.mockReturnValue({ start });
  const list = vi.mocked(listProviders);
  list.mockResolvedValue({ error: 'Unavailable', status: 503 });
  const container = document.createElement('div');
  const root = createRoot(container);
  const button = (text: string) =>
    [...container.querySelectorAll('button')].find((entry) => entry.textContent === text)!;
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('could not check');
    const before = list.mock.calls.length;
    await act(async () => button('Try again').click());
    expect(list).toHaveBeenCalledTimes(before + 1);
    expect(start).not.toHaveBeenCalled();
    await act(async () => button('Skip for now').click());
    expect(start).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});

it('keeps the login dialog mounted while an uncertain answer is reconciled', async () => {
  const flow = {
    id: 'f',
    providerId: 'test',
    providerName: 'Test',
    status: 'running',
    type: 'oauth',
    events: [],
    prompt: { id: 'p', type: 'text', message: 'Code' },
  } satisfies LoginFlowSnapshot;
  api.useStartPo.mockReturnValue({ start: vi.fn() });
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Sign in' }] }],
  });
  api.startLogin.mockResolvedValue({ flow });
  api.readLogin.mockResolvedValue({ flow });
  api.answerLogin.mockResolvedValue({ error: 'Answer response lost' });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    await act(async () => container.querySelector('button')!.click());
    let resolveRead!: (result: { error: string }) => void;
    vi.mocked(readLogin).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveRead = resolve;
      }),
    );
    const answer = () => container.querySelector<HTMLButtonElement>('[data-testid="answer"]')!;
    await act(async () => answer().click());
    expect(answer().disabled).toBe(true);
    expect(api.cancelLogin).not.toHaveBeenCalled();
    await act(async () => resolveRead({ error: 'Status unavailable' }));
    expect(container.querySelector('[data-testid="dialog-error"]')?.textContent).toBe('Status unavailable');
    expect(api.answerLogin).toHaveBeenCalledOnce();
    expect(api.cancelLogin).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
  }
});

it('opens the signed-in Cloud list when skipping a disconnected local model', async () => {
  const open = vi.fn();
  const start = vi.fn();
  api.openCloud = open;
  api.useStartPo.mockReturnValue({ start });
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Sign in' }] }],
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    await act(async () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Skip for now')!.click(),
    );
    expect(open).toHaveBeenCalledOnce();
    expect(start).not.toHaveBeenCalled();
  } finally {
    api.openCloud = undefined;
    await act(async () => root.unmount());
  }
});

it('starts the everyday Po when skipping a disconnected local model without Cloud', async () => {
  const start = vi.fn();
  api.openCloud = undefined;
  api.useStartPo.mockReturnValue({ start });
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Sign in' }] }],
  });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    await act(async () =>
      [...container.querySelectorAll('button')].find((b) => b.textContent === 'Skip for now')!.click(),
    );
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: 'generalist', alias: 'po' }));
  } finally {
    await act(async () => root.unmount());
  }
});

it('reloads providers and starts the everyday Po when model login succeeds', async () => {
  const start = vi.fn();
  api.openCloud = undefined;
  api.useStartPo.mockReturnValue({ start });
  const list = vi.mocked(listProviders);
  list.mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Sign in' }] }],
  });
  const runningFlow: LoginFlowSnapshot = {
    id: 'login-complete',
    providerId: 'test',
    providerName: 'Test',
    type: 'oauth',
    status: 'running',
    events: [],
  };
  api.startLogin.mockResolvedValueOnce({ flow: runningFlow });
  api.readLogin.mockResolvedValueOnce({ flow: { ...runningFlow, status: 'succeeded' } });
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () => root.render(createElement(OnboardingFlow)));
    const callsBeforeConnect = list.mock.calls.length;
    await act(async () => [...container.querySelectorAll('button')].find((b) => b.textContent === 'Connect')!.click());
    expect(api.startLogin).toHaveBeenCalledWith('test', 'oauth');
    expect(list).toHaveBeenCalledTimes(callsBeforeConnect + 1);
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith(expect.objectContaining({ id: 'generalist', alias: 'po' }));
  } finally {
    await act(async () => root.unmount());
  }
});
