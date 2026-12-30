import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  answerLogin,
  cancelLogin,
  classifyProvider,
  listProviders,
  logoutProvider,
  readLogin,
  startLogin,
  readProviderSharing,
  writeProviderSharing,
} from '../../src/web/lib/authApi';
import { providerRequestText, providerSetupReady, providerTarget } from '../../src/web/lib/providerRequests';

function respond(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const flow = {
  id: 'f1',
  providerId: 'anthropic',
  providerName: 'Anthropic',
  type: 'api_key',
  status: 'running',
  events: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Codex plugin requests', () => {
  const t = (_key: string, fallback: string, values?: Record<string, string>) =>
    fallback.replace(/{(\w+)}/g, (_, key: string) => values?.[key] ?? '');
  const provider = { id: 'openai-codex', name: 'Codex', methods: [], authenticated: { type: 'oauth' as const } };
  const request = {
    capability: 'connectors',
    pluginIds: ['@agimon-ai/po-image-gen', '@agimon-ai/po-voice', '@agimon-ai/po-web-search'],
    scopes: ['api.connectors.invoke', 'api.connectors.read'],
  };
  it('shows only active requests, preserving old payloads and the separate OpenAI provider', () => {
    expect(providerRequestText(provider, t)).toBe('');
    expect(providerSetupReady(provider)).toBe(true);
    expect(providerTarget('openai-codex')).toBe(provider.id);
    const current = { ...provider, poFeatures: { status: 'missing_scope' as const, requests: [request] } };
    expect(providerSetupReady(current)).toBe(false);
    expect(providerRequestText(current, t)).toBe(
      'Web Search, Image Generation, and Voice request connector read and invoke access.',
    );
    expect(providerRequestText({ ...current, id: 'openai' }, t)).toBe('');
    expect(
      providerRequestText(
        {
          ...provider,
          poFeatures: { status: 'ready', requests: [{ ...request, pluginIds: ['@agimon-ai/po-voice'] }] },
        },
        t,
      ),
    ).toBe('Voice requests connector read and invoke access.');
  });
  it('accepts optional attribution but rejects malformed requests', async () => {
    const providers = [
      provider,
      { ...provider, poFeatures: { status: 'ready' } },
      { ...provider, poFeatures: { status: 'ready', requests: [request] } },
    ];
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(respond(200, { providers }))
        .mockResolvedValueOnce(
          respond(200, { providers: [{ ...provider, poFeatures: { status: 'ready', requests: [{}] } }] }),
        ),
    );
    await expect(listProviders()).resolves.toEqual({ providers });
    await expect(listProviders()).resolves.toHaveProperty('error');
  });
});

describe('authApi', () => {
  it('reads sharing and preserves the authoritative edit permission', async () => {
    const settings = { providers: [{ id: 'anthropic', shared: false }], peers: [], editable: false };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, settings)));
    await expect(readProviderSharing()).resolves.toEqual({ settings });
  });

  it('treats a distinguishes a missing gateway from a malformed success', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(respond(404, {}))
      .mockResolvedValueOnce(new Response('<html>shell</html>'));
    vi.stubGlobal('fetch', fetchMock);
    await expect(readProviderSharing()).resolves.toEqual({ error: 'not-installed', status: 404 });
    await expect(readProviderSharing()).resolves.toEqual({ error: 'The hub answered 200.', status: 200 });
  });

  it('writes only the sharing flag and surfaces backend locality refusal', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(403, { error: 'Local callers only' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(writeProviderSharing('provider/id', true)).resolves.toEqual({
      error: 'Local callers only',
      status: 403,
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/gateway/providers/provider%2Fid', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ shared: true }),
    });
  });

  it('lists providers', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(respond(200, { providers: [{ id: 'anthropic', name: 'Anthropic', methods: [] }] }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(listProviders()).resolves.toEqual({
      providers: [{ id: 'anthropic', name: 'Anthropic', methods: [] }],
    });
    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/po/providers', undefined);
  });

  it('posts a login start and reads the flow back', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(201, { flow }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(startLogin('anthropic', 'api_key')).resolves.toEqual({ flow });
    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/po/logins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ providerId: 'anthropic', type: 'api_key' }),
    });
  });

  it('polls, answers, and cancels a flow by id', async () => {
    const fetchMock = vi.fn().mockImplementation(() => respond(200, { flow }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(readLogin('f 1')).resolves.toEqual({ flow });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/plugins/po/logins/f%201', undefined);
    await expect(answerLogin('f1', '1', 'sk')).resolves.toEqual({ flow });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/plugins/po/logins/f1/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ promptId: '1', value: 'sk' }),
    });
    await expect(cancelLogin('f1')).resolves.toEqual({ flow });
    expect(fetchMock).toHaveBeenLastCalledWith('/api/plugins/po/logins/f1', { method: 'DELETE' });
  });

  it('logs out a provider', async () => {
    const fetchMock = vi.fn().mockResolvedValue(respond(200, { providerId: 'anthropic' }));
    vi.stubGlobal('fetch', fetchMock);
    await expect(logoutProvider('anthropic')).resolves.toEqual({ ok: true });
    expect(fetchMock).toHaveBeenCalledWith('/api/plugins/po/providers/anthropic', { method: 'DELETE' });
  });

  it('relays the hub error, falls back to the status, and reports an unreachable hub', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(409, { error: 'already in progress' })));
    await expect(startLogin('anthropic', 'oauth')).resolves.toEqual({ error: 'already in progress', status: 409 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('nope', { status: 502 })));
    await expect(listProviders()).resolves.toEqual({ error: 'The hub answered 502.', status: 502 });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, { unexpected: true })));
    await expect(readLogin('f1')).resolves.toEqual({ error: 'The hub answered 200.', status: 200 });
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('refused')));
    await expect(logoutProvider('anthropic')).resolves.toEqual({ error: 'The cockpit hub is unreachable.' });
  });
});

it('classifies validated provider wire shapes without treating absent providers as models', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      respond(200, {
        providers: [{ id: 'openai-codex', name: 'Codex', methods: [{ type: 'oauth', label: 'Sign in' }] }],
      }),
    ),
  );
  const result = await listProviders();
  expect(classifyProvider(result, 'openai-codex')).toBe('model');
  expect(classifyProvider(result, 'missing')).toBe('unknown');
  expect(classifyProvider({ error: 'offline' }, 'openai-codex')).toBe('unknown');
  expect(classifyProvider(undefined, 'openai-codex')).toBe('unknown');
});

it.each([
  [listProviders, { providers: [{ id: 'p', name: 'Provider', methods: [{ type: 'bad', label: 'Sign in' }] }] }],
  [listProviders, { providers: [{ id: 'p', name: 'Provider', methods: [], kind: 'po-feature' }] }],
  [readProviderSharing, { providers: [{ id: 'p', shared: 1 }], peers: [] }],
  [readProviderSharing, { providers: [], peers: [{ hostId: 'p', status: 'invalid' }] }],
])('rejects invalid list items with the successful HTTP status', async (read, body) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(respond(200, body)));
  await expect(read()).resolves.toEqual({ error: 'The hub answered 200.', status: 200 });
});

it.each([
  listProviders,
  () => startLogin('p', 'oauth'),
  () => readLogin('f'),
  () => answerLogin('f', 'p', 'x'),
  () => cancelLogin('f'),
  () => logoutProvider('p'),
  readProviderSharing,
  () => writeProviderSharing('p', false),
])('preserves a string error code and live HTTP status', async (request) => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(respond(500, { error: 'Could not save', code: 'consent_not_saved' })),
  );
  await expect(request()).resolves.toEqual({ error: 'Could not save', code: 'consent_not_saved', status: 500 });
});
