// @vitest-environment jsdom
import { setHubRevisions } from '@agimon-ai/po-core/web';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { LoginEvent, LoginFlowSnapshot } from '../../src/types/auth';
import { ProviderSettings, type ProviderSettingsProps } from '../../src/web/features/settings/ProviderSettings';
import {
  answerLogin,
  cancelLogin,
  readLogin,
  readProviderSharing,
  startLogin,
  writeProviderSharing,
  listProviders,
} from '../../src/web/lib/authApi';
import { readDefaultThinking, readSettingsModels } from '../../src/web/lib/settingsApi';
import { dashboardStateFor, resetDashboardState } from '../../src/web/stores/dashboardStateStore';
import { bindTeam, type PoTeamClient } from '../../src/web/stores/teamStore';

vi.mock('@agimon-ai/po-core/web', async () => ({
  ...(await vi.importActual<object>('../../../po-core/src/web/services/hubRevisions/index.ts')),
  ...(await vi.importActual<object>('../../../po-core/src/web/services/i18n/index.ts')),
}));
vi.mock('../../src/web/lib/authApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/web/lib/authApi')>()),
  readLogin: vi.fn(),
  readProviderSharing: vi.fn(async () => ({ error: 'not-installed' })),
  writeProviderSharing: vi.fn(),
  logoutProvider: vi.fn(),
  startLogin: vi.fn(),
  answerLogin: vi.fn(),
  cancelLogin: vi.fn(),
  listProviders: vi.fn(async () => ({ providers: [] })),
}));
vi.mock('../../src/web/lib/settingsApi', () => ({
  readSettingsModels: vi.fn(),
  readDefaultModel: vi.fn(async () => ({ ok: true, model: null })),
  readDefaultTier: vi.fn(async () => ({ ok: true, tier: null })),
  readDefaultThinking: vi.fn(),
  readPinnedModels: vi.fn(async () => ({ ok: true, models: ['p/m'] })),
  readModelTiers: vi.fn(async () => ({
    ok: true,
    tiers: { fast: { models: [] }, standard: { models: [] }, strong: { models: [] } },
  })),
  writeModelTiers: vi.fn(),
  readModelHealth: vi.fn(async () => ({ ok: true, now: 0, entries: [] })),
  clearModelHealth: vi.fn(),
}));
const initialFlow: LoginFlowSnapshot = {
  id: 'login',
  providerId: 'test',
  providerName: 'Test',
  type: 'oauth',
  status: 'running',
  events: [],
};
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(readSettingsModels).mockResolvedValue({ ok: true, models: [] });
  vi.mocked(readDefaultThinking).mockResolvedValue({ ok: false, error: 'Not found', status: 404 });
  vi.mocked(readProviderSharing).mockResolvedValue({ error: 'not-installed' });
  vi.mocked(listProviders).mockResolvedValue({ providers: [] });
  // Most cases drive sign-in rows, which live on the Providers tab; Models is the default.
  dashboardStateFor<'models' | 'connections'>('providers/tab', 'models').setState(() => 'connections');
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  setHubRevisions('providers-test', {});
  resetDashboardState();
  bindTeam(undefined);
  vi.useRealTimers();
});

async function openFlow(flow: LoginFlowSnapshot): Promise<void> {
  dashboardStateFor<LoginFlowSnapshot | null>('providers/flow', null).setState(() => flow);
  vi.mocked(readLogin).mockResolvedValue({ flow });
  await act(async () => root.render(createElement(ProviderSettings)));
}

it('writes sharing locally, waits for confirmation, and refreshes the saved state', async () => {
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [], authenticated: { type: 'oauth', source: 'stored' } }],
  });
  vi.mocked(readProviderSharing)
    .mockResolvedValueOnce({ settings: { editable: true, providers: [], peers: [] } })
    .mockResolvedValueOnce({ settings: { editable: true, providers: [{ id: 'test', shared: true }], peers: [] } });
  vi.mocked(writeProviderSharing).mockResolvedValue({ ok: true });
  await act(async () => root.render(createElement(ProviderSettings)));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  await act(async () => toggle.click());
  expect(writeProviderSharing).toHaveBeenCalledWith('test', true);
  expect(toggle.getAttribute('aria-checked')).toBe('true');
});

it('never writes sharing for a remote caller and hides absent package controls', async () => {
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [], authenticated: { type: 'oauth', source: 'stored' } }],
  });
  vi.mocked(readProviderSharing).mockResolvedValue({
    settings: { editable: false, providers: [{ id: 'test', shared: true }], peers: [] },
  });
  await act(async () => root.render(createElement(ProviderSettings)));
  const toggle = container.querySelector<HTMLButtonElement>('[role="switch"]')!;
  expect(toggle.disabled).toBe(true);
  await act(async () => toggle.click());
  expect(writeProviderSharing).not.toHaveBeenCalled();
  vi.mocked(readProviderSharing).mockResolvedValue({ error: 'not-installed' });
  await act(async () => setHubRevisions('providers-test', { 'host:providers': 1 }));
  expect(container.querySelector('[role="switch"]')).toBeNull();
  expect(container.querySelector('[role="alert"]')).toBeNull();
});

it('fetches a push-driven login on providers revisions and never on a timer', async () => {
  await openFlow(initialFlow);
  expect(readLogin).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(1);
  await act(async () => setHubRevisions('providers-test', { 'host:providers': 1 }));
  expect(readLogin).toHaveBeenCalledTimes(2);
});

it.each([
  { type: 'auth_url', url: 'https://auth.example.test/device' },
  { type: 'device_code', verificationUri: 'https://auth.example.test/device', userCode: 'TEST-CODE' },
  { type: 'info', message: 'Open the device page', links: [{ url: 'https://auth.example.test/device' }] },
] satisfies LoginEvent[])(
  'renders delayed $type instructions before cancellation on an HTTP-only host',
  async (event) => {
    const flow = { ...initialFlow, pollIntervalMs: 1000 };
    await openFlow(flow);
    expect(document.querySelector('[data-testid="login-flow-events"] a')).toBeNull();
    vi.mocked(readLogin).mockResolvedValue({ flow: { ...flow, events: [event] } });

    await act(async () => vi.advanceTimersByTimeAsync(1000));

    expect(document.querySelector('[data-testid="login-flow-events"] a')?.getAttribute('href')).toBe(
      'https://auth.example.test/device',
    );
    if (event.type === 'device_code')
      expect(document.querySelector('[data-testid="login-flow-device-code"]')?.textContent).toBe('TEST-CODE');
    expect(document.querySelector('[data-testid="login-flow"]')?.getAttribute('data-status')).toBe('running');
    expect(document.querySelector('[data-testid="login-flow-cancel"]')).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expect(readLogin).toHaveBeenCalledTimes(3);
  },
);

it.each(['succeeded', 'failed', 'cancelled'] as const)('stops polling after the flow is %s', async (status) => {
  const flow = { ...initialFlow, pollIntervalMs: 1000 };
  await openFlow(flow);
  vi.mocked(readLogin).mockResolvedValue({ flow: { ...flow, status } });

  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(readLogin).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(2);
});

it('stops polling and preserves the running state when the flow read is refused', async () => {
  await openFlow({ ...initialFlow, pollIntervalMs: 1000 });
  vi.mocked(readLogin).mockResolvedValue({ error: 'Login flow not found.' });

  await act(async () => vi.advanceTimersByTimeAsync(1000));
  expect(document.querySelector('[data-testid="login-flow"]')?.getAttribute('data-status')).toBe('running');
  expect(document.querySelector('[data-testid="login-flow"] [role="alert"]')?.textContent).toContain(
    'Login flow not found.',
  );
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(2);
});

it('does not restart polling or overwrite cancellation when an earlier read returns late', async () => {
  const flow = { ...initialFlow, pollIntervalMs: 1000 };
  await openFlow(flow);
  let resolveRead!: (value: { flow: LoginFlowSnapshot }) => void;
  vi.mocked(readLogin).mockReturnValueOnce(
    new Promise((resolve) => {
      resolveRead = resolve;
    }),
  );
  await act(async () => vi.advanceTimersByTimeAsync(1000));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(2);
  await act(async () => {
    dashboardStateFor<LoginFlowSnapshot | null>('providers/flow', null).setState(() => ({
      ...flow,
      status: 'cancelled',
    }));
    resolveRead({ flow });
  });

  expect(document.querySelector('[data-testid="login-flow"]')?.getAttribute('data-status')).toBe('cancelled');
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(2);
});

it('clears the pending poll when the providers page unmounts', async () => {
  await openFlow({ ...initialFlow, pollIntervalMs: 1000 });
  await act(async () => root.render(null));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(readLogin).toHaveBeenCalledTimes(1);
});

it.each([
  ['consent_not_saved', undefined, 'false', 'Write failed'],
  [undefined, false, 'false', 'Sharing is off now; Po could not confirm the setting was saved.'],
  [undefined, true, 'true', 'Write failed'],
  [undefined, null, undefined, 'Write failed'],
  [undefined, undefined, undefined, 'Write failed'],
] as const)(
  'reconciles failed unshare (%s, %s) without assuming missing entries are off',
  async (code, confirmed, checked, message) => {
    vi.mocked(listProviders).mockResolvedValue({
      providers: [{ id: 'test', name: 'Test', methods: [], authenticated: { type: 'oauth' } }],
    });
    vi.mocked(readProviderSharing).mockResolvedValueOnce({
      settings: { editable: true, providers: [{ id: 'test', shared: true }], peers: [] },
    });
    vi.mocked(readProviderSharing).mockResolvedValue(
      confirmed === null
        ? { error: 'Read failed' }
        : {
            settings: {
              editable: true,
              providers: confirmed === undefined ? [] : [{ id: 'test', shared: confirmed }],
              peers: [],
            },
          },
    );
    vi.mocked(writeProviderSharing).mockResolvedValue({ error: 'Write failed', ...(code ? { code } : {}) });
    await act(async () => root.render(createElement(ProviderSettings)));
    await act(async () => container.querySelector<HTMLButtonElement>('[role="switch"]')!.click());
    expect(container.querySelector('[role="switch"]')?.getAttribute('aria-checked')).toBe(checked);
    expect(container.textContent).toContain(message);
    const retry = container.querySelector<HTMLButtonElement>('[data-testid="provider-unshare-retry"]')!;
    await act(async () => retry.click());
    expect(vi.mocked(writeProviderSharing).mock.calls).toEqual([
      ['test', false],
      ['test', false],
    ]);
  },
);

const connectedProvider = {
  id: 'test',
  name: 'Test',
  methods: [],
  authenticated: { type: 'oauth', source: 'stored' },
} as const;

it.each([
  ['unresolved', false, 'owner'],
  ['local', true, 'member'],
  ['self-host-owner', true, 'member'],
  ['hosted-org', false, 'member'],
  ['hosted-org', true, 'owner'],
  ['hosted-org', true, 'admin'],
] as const)('applies %s mode with organization role %s', async (targetMode, editable, role) => {
  const read = vi.fn(async () => ({ id: 'org', name: 'Org', role, people: [], invites: [] }));
  bindTeam({ read } as unknown as PoTeamClient);
  vi.mocked(listProviders).mockResolvedValue({ providers: [{ ...connectedProvider, methods: [] }] });
  await act(async () => root.render(createElement<ProviderSettingsProps>(ProviderSettings, { targetMode })));
  const actions = container.querySelector<HTMLButtonElement>('[data-testid="provider-actions-test"]');
  expect(Boolean(actions && !actions.disabled)).toBe(editable);
  expect(read).toHaveBeenCalledTimes(targetMode === 'hosted-org' ? 1 : 0);
});

it('shows the member notice and rechecks the role on a live hosted 403', async () => {
  const read = vi.fn().mockResolvedValueOnce({ role: 'owner' }).mockResolvedValue({ role: 'member' });
  bindTeam({ read } as unknown as PoTeamClient);
  vi.mocked(listProviders).mockResolvedValue({
    providers: [{ id: 'test', name: 'Test', methods: [{ type: 'oauth', label: 'Browser sign-in' }] }],
  });
  vi.mocked(startLogin).mockResolvedValue({ error: 'Refused', status: 403 });
  await act(async () =>
    root.render(createElement<ProviderSettingsProps>(ProviderSettings, { targetMode: 'hosted-org' })),
  );
  const button = container.querySelector<HTMLButtonElement>('[data-testid="provider-login-oauth-test"]')!;
  await act(async () => button.click());
  expect(read).toHaveBeenCalledTimes(2);
  expect(container.querySelector('[data-testid="provider-login-oauth-test"]')).toBeNull();
  expect(container.textContent).toContain('Only organization owners and admins');
});

it('keeps last-known provider rows read-only when their refresh fails', async () => {
  vi.mocked(listProviders)
    .mockResolvedValueOnce({ providers: [{ ...connectedProvider, methods: [] }] })
    .mockResolvedValue({ error: 'Provider list unavailable', status: 500 });
  await act(async () => root.render(createElement(ProviderSettings)));
  await act(async () => setHubRevisions('providers-test', { 'host:providers': 5 }));
  expect(container.querySelector('[data-testid="provider-actions-test"]')).toBeNull();
  expect(container.textContent).toContain('Provider list unavailable');
  expect(container.textContent).toContain('Try again');
});

it('hides only a thinking 404 and never labels pins disconnected on catalog failure', async () => {
  dashboardStateFor<'models' | 'connections'>('providers/tab', 'models').setState(() => 'models');
  vi.mocked(listProviders).mockResolvedValue({ providers: [{ ...connectedProvider, methods: [] }] });
  vi.mocked(readSettingsModels).mockResolvedValue({ ok: false, error: 'Model catalog unavailable', status: 500 });
  await act(async () => root.render(createElement(ProviderSettings)));
  expect(container.querySelector('[data-testid="provider-default-thinking"]')).toBeNull();
  const pins = container.querySelector('[data-testid="provider-pinned-models"]')!;
  expect(pins.textContent).toContain('Model catalog unavailable');
  expect(pins.textContent).toContain('p/m');
  expect(pins.textContent).not.toContain('Not connected');
  vi.mocked(readDefaultThinking).mockResolvedValue({ ok: false, error: 'Malformed thinking response', status: 200 });
  await act(async () => setHubRevisions('providers-test', { 'host:providers': 6 }));
  const thinking = container.querySelector('[data-testid="provider-default-thinking"]')!;
  expect(thinking.textContent).toContain('Malformed thinking response');
  expect(thinking.textContent).toContain('Try again');
});

it('blocks option selection, Escape and Cancel until an answer status read settles', async () => {
  const flow: LoginFlowSnapshot = {
    ...initialFlow,
    prompt: { id: 'prompt', type: 'select', message: 'Account', options: [{ id: 'option', label: 'Use account' }] },
  };
  await openFlow(flow);
  let resolveRead!: (result: { error: string }) => void;
  vi.mocked(answerLogin).mockResolvedValue({ flow });
  vi.mocked(readLogin).mockReturnValueOnce(
    new Promise((resolve) => {
      resolveRead = resolve;
    }),
  );
  const find = (id: string) => document.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
  const option = find('login-prompt-option-option');
  const cancel = find('login-flow-cancel');
  await act(async () => option.click());
  expect(option.disabled).toBe(true);
  expect(cancel.disabled).toBe(true);
  await act(async () => {
    option.click();
    cancel.click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  expect(answerLogin).toHaveBeenCalledOnce();
  expect(cancelLogin).not.toHaveBeenCalled();
  await act(async () => resolveRead({ error: 'Status unavailable' }));
  expect(find('login-flow').querySelector('[role="alert"]')?.textContent).toContain('Status unavailable');
  expect(option.disabled).toBe(true);
});
