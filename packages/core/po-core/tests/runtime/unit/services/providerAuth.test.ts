import { describe, expect, it, vi } from 'vitest';

import { createProviderAuth } from '../../../../src/services/providerAuth';
import type { AuthRuntime, LoginInteraction } from '../../../../src/types/server/auth';

function runtime(): AuthRuntime {
  return {
    getProviders: () => [
      {
        id: 'zeta',
        name: 'Zeta',
        auth: { oauth: { name: 'OAuth', loginLabel: 'Sign in' }, apiKey: { name: 'Key', login: true } },
      },
      { id: 'alpha', name: 'Alpha', auth: { apiKey: { name: 'Ambient key' } } },
    ],
    getProviderAuthStatus: (id) =>
      id === 'zeta' ? { configured: true, source: 'stored', label: 'credential store' } : { configured: false },
    getAvailableSnapshot: () => [
      { provider: 'zeta', id: 'model-a' },
      { provider: 'alpha', id: 'model-b' },
      { provider: 'missing', id: 'model-c' },
    ],
    hasConfiguredAuth: (id) => id !== 'alpha',
    isUsingOAuth: () => true,
    refresh: vi.fn(async () => undefined),
    login: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
  };
}

describe('provider auth', () => {
  it.each(['callback', 'manual', 'cancel', 'local', 'unavailable'] as const)(
    'handles OpenRouter sign-in: %s',
    async (mode) => {
      const current = runtime();
      current.getProviders = () => [{ id: 'openrouter', name: 'OpenRouter', auth: { oauth: { name: 'OAuth' } } }];
      const loopback = 'http://127.0.0.1:1234/oauth/callback/nonce';
      const authorize = new URL('https://openrouter.ai/auth');
      authorize.search = new URLSearchParams({
        callback_url: loopback,
        code_challenge: 'fixture',
        code_challenge_method: 'S256',
      }).toString();
      const received = vi.fn();
      current.login = async (_provider, _type, interaction) => {
        interaction.notify({ type: 'auth_url', url: authorize.href });
        received(await interaction.prompt({ type: 'manual_code', message: 'Paste redirect', placeholder: loopback }));
      };
      let resolveCallback!: (result: { code: string; state: string }) => void;
      const callback = new Promise<{ code: string; state: string }>((resolve) => {
        resolveCallback = resolve;
      });
      const redirect = {
        redirectUri: 'https://phone.example/oauth/callback',
        reserve: vi.fn(async (_state: string) => {
          if (mode === 'unavailable') throw new Error('full');
        }),
        wait: vi.fn((_state: string) => callback),
        cancel: vi.fn(),
      };
      const auth = createProviderAuth({ runtime: async () => current, oauthRedirect: () => redirect });
      const started = await auth.startLogin('openrouter', 'oauth', mode !== 'local');
      if (!started.ok) throw new Error('login refused');
      const { id } = started.flow;
      await vi.waitFor(() => expect(auth.getLogin(id)?.prompt).toBeDefined());
      const flow = auth.getLogin(id)!;
      const event = flow.events[0];
      if (event?.type !== 'auth_url') throw new Error('No authorization URL');
      const url = new URL(event.url);
      const target = new URL(url.searchParams.get('callback_url')!);
      if (mode === 'local' || mode === 'unavailable') {
        expect(target.href).toBe(loopback);
        expect(redirect.wait).not.toHaveBeenCalled();
        if (mode === 'local') expect(redirect.reserve).not.toHaveBeenCalled();
        auth.close();
        return;
      }
      const state = target.searchParams.get('state')!;
      expect(state.length).toBeGreaterThan(16);
      expect(target.origin + target.pathname).toBe(redirect.redirectUri);
      expect(url.searchParams.get('code_challenge')).toBe('fixture');
      expect(redirect.reserve.mock.calls[0]?.[0]).toBe(state);
      expect(redirect.wait.mock.calls[0]?.[0]).toBe(state);
      if (mode === 'manual') auth.answerLogin(id, flow.prompt!.id, 'pasted');
      if (mode === 'cancel') auth.cancelLogin(id);
      resolveCallback({ code: 'synthetic', state });
      await vi.waitFor(() => expect(redirect.cancel).toHaveBeenCalledWith(state));
      if (mode === 'cancel') expect(received).not.toHaveBeenCalled();
      else expect(received).toHaveBeenCalledExactlyOnceWith(mode === 'manual' ? 'pasted' : 'synthetic');
      auth.close();
    },
  );
  it('groups the live request snapshot only on Codex and never serializes private registration data', async () => {
    const current = runtime();
    current.getProviders = () => ['openai', 'openai-codex'].map((id) => ({ id, name: id, auth: {} }));
    const request = {
      providerId: 'openai-codex',
      capability: 'connectors',
      scopes: ['api.connectors.read', 'api.connectors.invoke'],
      pluginId: 'voice',
      private: 'secret',
    };
    const requests: (typeof request)[] = [];
    const auth = createProviderAuth({
      runtime: async () => current,
      poFeatureRequests: () => requests,
      poFeatureStatus: async () => 'missing_scope',
    });
    expect((await auth.listProviders())[1]?.poFeatures?.requests).toEqual([]);
    requests.push(request, request, { ...request, pluginId: 'image', scopes: [...request.scopes].reverse() });
    const [openai, codex] = await auth.listProviders();
    expect(openai).not.toHaveProperty('poFeatures');
    expect(codex?.poFeatures).toEqual({
      status: 'missing_scope',
      requests: [
        {
          capability: 'connectors',
          scopes: ['api.connectors.invoke', 'api.connectors.read'],
          pluginIds: ['image', 'voice'],
        },
      ],
    });
    requests.length = 0;
    expect((await auth.listProviders())[1]?.poFeatures?.requests).toEqual([]);
  });

  it('sorts providers, reports only startable methods, refreshes without network, and lists usable models', async () => {
    const current = runtime();
    const load = vi.fn(async () => current);
    const auth = createProviderAuth({ runtime: load });
    expect(await auth.listProviders()).toEqual([
      { id: 'alpha', name: 'Alpha', methods: [] },
      {
        id: 'zeta',
        name: 'Zeta',
        methods: [
          { type: 'oauth', label: 'Sign in' },
          { type: 'api_key', label: 'Key' },
        ],
        authenticated: { type: 'oauth', source: 'stored' },
      },
    ]);
    expect(current.refresh).toHaveBeenCalledWith({ allowNetwork: false });
    expect(await auth.listModels()).toEqual([
      { value: 'zeta/model-a', label: 'model-a', group: 'Zeta' },
      { value: 'missing/model-c', label: 'model-c', group: 'missing' },
    ]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each([
    { source: 'stored', label: 'OAuth', expected: 'stored' },
    { source: 'env', label: 'PROVIDER_API_KEY', expected: 'PROVIDER_API_KEY' },
    { source: undefined, label: undefined, expected: undefined },
  ])(
    'preserves credential provenance for $source instead of using its display label',
    async ({ source, label, expected }) => {
      const current = runtime();
      current.getProviderAuthStatus = () => ({ configured: true, source, label });
      const auth = createProviderAuth({ runtime: async () => current });
      expect((await auth.listProviders()).find((provider) => provider.id === 'zeta')?.authenticated).toEqual({
        type: 'oauth',
        source: expected,
      });
    },
  );
  it('refreshes before listing models, so an extension-registered provider is listed', async () => {
    const current = runtime();
    let refreshed = false;
    current.refresh = vi.fn(async () => {
      refreshed = true;
    });
    current.getAvailableSnapshot = () => (refreshed ? [{ provider: 'zeta', id: 'late' }] : []);
    const auth = createProviderAuth({ runtime: async () => current });
    expect(await auth.listModels()).toEqual([{ value: 'zeta/late', label: 'late', group: 'Zeta' }]);
  });
  it('continues with a stale snapshot after refresh fails, and retries a failed runtime load', async () => {
    const current = runtime();
    current.refresh = vi.fn(async () => {
      throw new Error('offline');
    });
    const load = vi.fn().mockRejectedValueOnce(new Error('startup')).mockResolvedValue(current);
    const notice = vi.fn();
    const auth = createProviderAuth({ runtime: load, onNotice: notice });
    await expect(auth.listProviders()).rejects.toThrow('startup');
    expect((await auth.listProviders()).map((provider) => provider.id)).toEqual(['alpha', 'zeta']);
    expect(load).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalledWith('provider auth refresh failed: offline');
  });

  it('rejects unknown and unsupported logins, then preserves a completed result', async () => {
    const current = runtime();
    let complete!: () => void;
    current.login = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          complete = resolve;
        }),
    );
    const notice = vi.fn();
    const auth = createProviderAuth({ runtime: async () => current, onNotice: notice });
    expect(await auth.startLogin('missing', 'oauth')).toMatchObject({ ok: false, code: 'unknown_provider' });
    expect(await auth.startLogin('alpha', 'oauth')).toMatchObject({ ok: false, code: 'unsupported_method' });
    const started = await auth.startLogin('zeta', 'oauth', true);
    expect(started.ok).toBe(true);
    if (!started.ok) throw new Error('expected login to start');
    expect(started.flow.remote).toBe(true);
    expect(auth.answerLogin('unknown', '1', 'value')).toBe('unknown_flow');
    expect(auth.answerLogin(started.flow.id, '1', 'value')).toBe('not_waiting');
    complete();
    await vi.waitFor(() => expect(auth.getLogin(started.flow.id)?.status).toBe('succeeded'));
    expect(notice).toHaveBeenCalledWith('signed in to Zeta (oauth)');
    const next = await auth.startLogin('zeta', 'api_key');
    expect(next.ok).toBe(true);
    expect(auth.getLogin(started.flow.id)).toBeUndefined();
    auth.close();
    if (next.ok) expect(auth.getLogin(next.flow.id)).toBeUndefined();
  });

  it('replaces a sign-in left running, so a closed tab never blocks the next try', async () => {
    const current = runtime();
    current.login = vi.fn(
      (_id: string, _type: string, _interaction: LoginInteraction) => new Promise<void>(() => undefined),
    );
    const auth = createProviderAuth({ runtime: async () => current });
    const abandoned = await auth.startLogin('zeta', 'oauth');
    const retry = await auth.startLogin('zeta', 'oauth');
    if (!abandoned.ok || !retry.ok) throw new Error('expected both logins to start');
    expect(auth.getLogin(abandoned.flow.id)?.status).toBe('cancelled');
    expect(auth.getLogin(retry.flow.id)?.status).toBe('running');
    expect(current.login).toHaveBeenCalledTimes(2);
  });
  it('routes answers to a pending login and cancels it', async () => {
    const current = runtime();
    let pending!: Promise<string>;
    let interaction!: LoginInteraction;
    current.login = vi.fn(async (_providerId, _type, value) => {
      interaction = value;
      pending = value.prompt({ type: 'text', message: 'Code?' });
      await pending;
    });
    const auth = createProviderAuth({ runtime: async () => current });
    const started = await auth.startLogin('zeta', 'oauth');
    if (!started.ok) throw new Error('expected login to start');
    expect(auth.getLogin(started.flow.id)?.prompt).toMatchObject({ id: '1', message: 'Code?' });
    expect(auth.answerLogin(started.flow.id, 'wrong', 'answer')).toBe('not_waiting');
    expect(auth.answerLogin(started.flow.id, '1', 'answer')).toBe('answered');
    await expect(pending).resolves.toBe('answer');
    await vi.waitFor(() => expect(auth.getLogin(started.flow.id)?.status).toBe('succeeded'));
    expect(interaction.signal.aborted).toBe(false);
    expect(auth.cancelLogin('unknown')).toBeUndefined();
    expect(auth.cancelLogin(started.flow.id)?.status).toBe('succeeded');
  });

  it('reports safe cleanup failures without undoing logout', async () => {
    const onNotice = vi.fn();
    const auth = createProviderAuth({
      runtime: async () => runtime(),
      onNotice,
      onLogout: async () => {
        throw Object.assign(new Error('private token'), { code: 'EACCES' });
      },
    });
    expect(await auth.logout('zeta')).toEqual({ ok: true });
    expect(onNotice).toHaveBeenCalledWith(
      'signed out of Zeta, but post-sign-out cleanup could not finish (permission denied)',
    );
    expect(JSON.stringify(onNotice.mock.calls)).not.toContain('private token');
    auth.close();
  });

  it('reports login and logout failures, and signs out known providers', async () => {
    const current = runtime();
    current.login = vi.fn(async () => {
      throw new Error('denied');
    });
    current.logout = vi.fn().mockRejectedValueOnce('offline').mockResolvedValue(undefined);
    const notice = vi.fn();
    const auth = createProviderAuth({ runtime: async () => current, onNotice: notice });
    const started = await auth.startLogin('zeta', 'oauth');
    if (!started.ok) throw new Error('expected login to start');
    await vi.waitFor(() => expect(auth.getLogin(started.flow.id)).toMatchObject({ status: 'failed', error: 'denied' }));
    expect(await auth.logout('missing')).toMatchObject({ ok: false, code: 'unknown_provider' });
    expect(await auth.logout('zeta')).toEqual({ ok: false, code: 'runtime', error: 'offline' });
    expect(await auth.logout('zeta')).toEqual({ ok: true });
    expect(notice).toHaveBeenCalledWith('signed out of Zeta');
  });
});

it('notifies after a flow is registered and after runtime completion and logout', async () => {
  const current = runtime();
  let finish!: () => void;
  current.login = () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  let id: string | undefined;
  const statuses: (string | undefined)[] = [];
  const auth = createProviderAuth({
    runtime: async () => current,
    onChange: () => {
      statuses.push(id ? auth.getLogin(id)?.status : 'started');
    },
  });
  const result = await auth.startLogin('zeta', 'oauth');
  if (!result.ok) throw new Error(result.error);
  id = result.flow.id;
  expect(auth.getLogin(id)?.status).toBe('running');
  finish();
  await Promise.resolve();
  expect(statuses).toEqual(['started', 'succeeded']);
  await auth.logout('zeta');
  expect(statuses).toHaveLength(3);
});
