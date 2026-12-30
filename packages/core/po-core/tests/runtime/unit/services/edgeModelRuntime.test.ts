import {
  envApiKeyAuth,
  fauxAssistantMessage,
  fauxProvider,
  InMemoryCredentialStore,
  InMemoryModelsStore,
  type AnyModel,
  type Provider,
} from '@earendil-works/pi-ai';
import { describe, expect, it, vi } from 'vitest';

import {
  createOwnerBackedModelRuntime,
  createProviderAuthOwner,
  sanitizeModelsEntry,
} from '../../../../src/services/edgeModelRuntime';
import { createProviderAuth } from '../../../../src/services/providerAuth';
/** A keyed provider whose replies echo the API key the request carried. */
function keyedProvider(id: string): Provider {
  const faux = fauxProvider({ provider: id, models: [{ id: `${id}-model` }] });
  const echo = (_context: unknown, options: { apiKey?: string } | undefined) =>
    fauxAssistantMessage(`key=${options?.apiKey ?? 'none'}`);
  faux.setResponses(Array.from({ length: 8 }, () => echo));
  return { ...faux.provider, auth: { apiKey: envApiKeyAuth(`${id} key`, ['KEYED_ENV']) } };
}

/** An OAuth-only subscription provider whose refresh rotates the token once per call. */
function oauthProvider(refresh: NonNullable<Provider['auth']['oauth']>['refresh']): Provider {
  const faux = fauxProvider({ provider: 'sub', models: [{ id: 'sub-model' }] });
  return {
    ...faux.provider,
    auth: {
      oauth: {
        name: 'Sub',
        isSubscription: true,
        login: async () => ({ type: 'oauth', access: 'a0', refresh: 'r0', expires: Date.now() + 3_600_000 }),
        refresh,
        toAuth: async (credential) => ({ apiKey: credential.access }),
      },
    },
  };
}

const typedKey = (key: string) => ({
  signal: new AbortController().signal,
  prompt: async () => key,
  notify: () => undefined,
});

describe('edge model runtime', () => {
  it.each(['api_key', 'oauth'] as const)(
    'marks owner-held %s credentials as stored and permits sign out',
    async (type) => {
      const credentials = new InMemoryCredentialStore();
      const providerId = type === 'oauth' ? 'sub' : 'keyed';
      const owner = createProviderAuthOwner({
        credentials,
        modelsStore: new InMemoryModelsStore(),
        providers: () => [keyedProvider('keyed'), oauthProvider(async (credential) => credential)],
      });
      const auth = createProviderAuth({ runtime: async () => owner.authRuntime });
      await owner.authRuntime.login(providerId, type, typedKey('sk-test-key'));
      expect(owner.authRuntime.getProviderAuthStatus(providerId)).toEqual({ configured: true, source: 'stored' });
      const snapshot = await owner.service.snapshot();
      if (!('providers' in snapshot)) throw new Error('Expected a full provider snapshot');
      expect(snapshot.providers).toContainEqual(expect.objectContaining({ id: providerId, type, source: 'stored' }));
      expect((await auth.listProviders()).find((provider) => provider.id === providerId)?.authenticated).toEqual({
        type,
        source: 'stored',
      });
      expect(await auth.logout(providerId)).toEqual({ ok: true });
      expect(owner.authRuntime.getProviderAuthStatus(providerId)).toEqual({ configured: false });
      expect(
        (await auth.listProviders()).find((provider) => provider.id === providerId)?.authenticated,
      ).toBeUndefined();
      expect(await credentials.list()).toEqual([]);
    },
  );

  it('does not call configured auth stored when no credential is saved', async () => {
    const provider: Provider = {
      ...keyedProvider('external'),
      auth: {
        apiKey: {
          name: 'External',
          check: async () => ({ type: 'api_key', source: 'external' }),
          resolve: async () => ({ auth: {}, source: 'external' }),
        },
      },
    };
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [provider],
    });
    await owner.service.snapshot();
    expect(owner.authRuntime.getProviderAuthStatus('external')).toEqual({ configured: true, source: 'external' });
  });

  it('loads the built-in providers lazily and keeps a custom provider that reuses a built-in id', async () => {
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      customProviders: [
        {
          id: 'openrouter',
          name: 'Mine',
          baseUrl: 'https://llm.test/v1',
          api: 'openai-completions',
          models: [{ id: 'm' }],
        },
      ],
    });
    await owner.service.snapshot();
    const ids = owner.authRuntime.getProviders().map((provider) => provider.id);
    expect(ids).toContain('anthropic');
    expect(owner.authRuntime.getProviders().find((provider) => provider.id === 'openrouter')?.name).toBe('Mine');
    const session = await createOwnerBackedModelRuntime({ owner: owner.service });
    expect(session.getProvider('anthropic')).toBeDefined();
  });
  it('lets a session use an owner-held key without ever holding or showing it', async () => {
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [keyedProvider('keyed')],
    });
    await owner.authRuntime.login('keyed', 'api_key', typedKey('sk-secret'));

    const snapshot = await owner.service.snapshot();
    expect(JSON.stringify(snapshot)).not.toContain('sk-secret');
    expect(snapshot).toMatchObject({
      providers: [{ id: 'keyed', type: 'api_key', subscription: false }],
      available: [{ provider: 'keyed', id: 'keyed-model', type: 'chat' }],
    });
    expect(await owner.service.snapshot((snapshot as { version: number }).version)).toEqual({
      version: snapshot.version,
    });

    const session = await createOwnerBackedModelRuntime({
      owner: owner.service,
      providers: () => [keyedProvider('keyed')],
    });
    expect(session.hasConfiguredAuth('keyed')).toBe(true);
    expect((await session.getAvailable()).map((model) => model.id)).toEqual(['keyed-model']);
    const model = session.getModel('keyed', 'keyed-model');
    if (model === undefined) throw new Error('keyed-model is missing');
    const reply = await session.completeSimple(model, { messages: [] });
    expect(reply.content).toEqual([{ type: 'text', text: 'key=sk-secret' }]);
    await expect(session.setRuntimeApiKey('keyed', 'sk-other')).rejects.toThrow('Settings → Providers');
  });

  it('never reads ambient env on the shared host', async () => {
    const before = process.env.KEYED_ENV;
    process.env.KEYED_ENV = 'host-key';
    try {
      const owner = createProviderAuthOwner({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        providers: () => [keyedProvider('keyed')],
      });
      expect(await owner.service.resolveAuth('keyed')).not.toHaveProperty('auth');
      expect(await owner.service.snapshot()).toMatchObject({ providers: [] });
    } finally {
      if (before === undefined) delete process.env.KEYED_ENV;
      else process.env.KEYED_ENV = before;
    }
  });

  it('follows the owner when an admin logs out, without a session restart', async () => {
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [keyedProvider('keyed')],
    });
    await owner.authRuntime.login('keyed', 'api_key', typedKey('sk-secret'));
    const session = await createOwnerBackedModelRuntime({
      owner: owner.service,
      providers: () => [keyedProvider('keyed')],
    });
    expect(session.hasConfiguredAuth('keyed')).toBe(true);

    await owner.authRuntime.logout('keyed');
    expect(await session.getAuth('keyed')).toBeUndefined();
    await vi.waitFor(() => expect(session.hasConfiguredAuth('keyed')).toBe(false));
  });

  it('refreshes an expired OAuth token once on the owner and keeps it there', async () => {
    const refresh = vi.fn(async () => ({
      type: 'oauth' as const,
      access: 'a1',
      refresh: 'r1',
      expires: Date.now() + 3_600_000,
    }));
    const credentials = new InMemoryCredentialStore();
    await credentials.modify('sub', async () => ({ type: 'oauth', access: 'a0', refresh: 'r0', expires: 0 }));
    const owner = createProviderAuthOwner({
      credentials,
      modelsStore: new InMemoryModelsStore(),
      providers: () => [oauthProvider(refresh)],
    });
    const session = await createOwnerBackedModelRuntime({
      owner: owner.service,
      providers: () => [oauthProvider(refresh)],
    });
    expect(session.isUsingSubscription('sub')).toBe(true);

    const [first, second] = await Promise.all([session.getAuth('sub'), session.getAuth('sub')]);
    expect(first?.auth.apiKey).toBe('a1');
    expect(second?.auth.apiKey).toBe('a1');
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await credentials.read('sub')).toMatchObject({ access: 'a1', refresh: 'r1' });
    expect(JSON.stringify(await owner.service.snapshot())).not.toMatch(/a1|r1/);
  });

  it('shares hand-added endpoints with sessions', async () => {
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [],
    });
    await owner.setCustomProviders([
      {
        id: 'lab',
        name: 'Lab',
        baseUrl: 'https://llm.example.test/v1',
        api: 'openai-completions',
        models: [{ id: 'lab-1' }],
      },
    ]);
    await owner.authRuntime.login('lab', 'api_key', typedKey('sk-lab'));
    const session = await createOwnerBackedModelRuntime({ owner: owner.service, providers: () => [] });
    expect(session.getModel('lab', 'lab-1')).toMatchObject({
      baseUrl: 'https://llm.example.test/v1',
      contextWindow: 128000,
      maxTokens: 16384,
    });
    expect(session.hasConfiguredAuth('lab')).toBe(true);
    expect((await session.getAuth('lab'))?.auth.apiKey).toBe('sk-lab');
  });

  it.each([
    [true, []],
    [undefined, undefined],
    ['yes', undefined],
  ] as const)(
    'sends tools: [] after tool history only when a completions endpoint sets the flag (%s)',
    async (flag, tools) => {
      const owner = createProviderAuthOwner({
        credentials: new InMemoryCredentialStore(),
        modelsStore: new InMemoryModelsStore(),
        providers: () => [],
      });
      await owner.setCustomProviders([
        {
          id: 'proxy',
          name: 'Proxy',
          baseUrl: 'https://llm.example.test/v1',
          api: 'openai-completions',
          models: [{ id: 'p-1' }],
          // A stored definition is JSON, so a non-boolean can arrive here.
          ...(flag === undefined ? {} : { requiresToolsWithToolHistory: flag as boolean }),
        },
      ]);
      await owner.authRuntime.login('proxy', 'api_key', typedKey('sk-proxy'));
      const session = await createOwnerBackedModelRuntime({ owner: owner.service, providers: () => [] });
      const model = session.getModel('proxy', 'p-1');
      if (model === undefined) throw new Error('p-1 is missing');
      const bodies: Record<string, unknown>[] = [];
      const fetch = async (_input: unknown, init?: { body?: unknown }) => {
        bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response('{}', { status: 400 });
      };
      const usage = {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
      await session.completeSimple(
        model,
        {
          messages: [
            { role: 'user', content: 'read it', timestamp: 0 },
            {
              role: 'assistant',
              content: [{ type: 'toolCall', id: 'c1', name: 'read', arguments: {} }],
              api: 'openai-completions',
              provider: 'proxy',
              model: 'p-1',
              usage,
              stopReason: 'toolUse',
              timestamp: 0,
            },
            {
              role: 'toolResult',
              toolCallId: 'c1',
              toolName: 'read',
              content: [{ type: 'text', text: 'ok' }],
              isError: false,
              timestamp: 0,
            },
          ],
        },
        { fetch: fetch as typeof globalThis.fetch, maxRetries: 0 },
      );
      expect(bodies.length).toBeGreaterThan(0);
      expect(bodies[0]?.tools).toEqual(tools);
    },
  );
  it('tells sessions the default model an admin picks, as a new snapshot version', async () => {
    let stored: string | undefined;
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [keyedProvider('keyed')],
      defaultModel: { read: () => stored, write: (model) => void (stored = model) },
    });
    const before = await owner.service.snapshot();
    expect(before).not.toHaveProperty('defaultModel');
    await owner.defaultModel.write('keyed/keyed-model');
    const after = await owner.service.snapshot(before.version);
    expect(after).toMatchObject({ defaultModel: 'keyed/keyed-model' });
    expect(after.version).not.toBe(before.version);
    expect(await owner.defaultModel.read()).toBe('keyed/keyed-model');
  });

  it('tells sessions the default thinking level an admin picks, as a new snapshot version', async () => {
    let stored: string | undefined;
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
      providers: () => [keyedProvider('keyed')],
      defaultThinking: { read: () => stored, write: (level) => void (stored = level) },
    });
    const before = await owner.service.snapshot();
    expect(before).not.toHaveProperty('defaultThinking');
    await owner.defaultThinking.write('high');
    const after = await owner.service.snapshot(before.version);
    expect(after).toMatchObject({ defaultThinking: 'high' });
    expect(after.version).not.toBe(before.version);
    expect(await owner.defaultThinking.read()).toBe('high');
    await owner.defaultThinking.write(undefined);
    const cleared = await owner.service.snapshot(after.version);
    expect(cleared).not.toHaveProperty('defaultThinking');
  });

  it('strips headers and URL secrets from catalogs that leave the owner', () => {
    const model = {
      id: 'm',
      name: 'm',
      api: 'openai-completions',
      provider: 'radius',
      baseUrl: 'https://user:pass@gw.example.test/v1?token=t#x',
      headers: { authorization: 'Bearer t' },
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    } as unknown as AnyModel;
    const clean = sanitizeModelsEntry({ models: [model, { ...model, baseUrl: 'https://gw.example.test/v1' }] });
    expect(clean.models[0]).not.toHaveProperty('headers');
    expect(clean.models[0]?.baseUrl).toBe('https://gw.example.test/v1');
    expect(clean.models[1]?.baseUrl).toBe('https://gw.example.test/v1');
  });

  it('exposes built-in model additions such as gpt-6.3-astra on openai and openai-codex', async () => {
    const owner = createProviderAuthOwner({
      credentials: new InMemoryCredentialStore(),
      modelsStore: new InMemoryModelsStore(),
    });
    await owner.service.snapshot();
    const session = await createOwnerBackedModelRuntime({ owner: owner.service });

    expect(session.getModel('openai', 'gpt-6.3-astra')).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      provider: 'openai',
      api: 'openai-responses',
    });
    expect(session.getModel('openai-codex', 'gpt-6.3-astra')).toMatchObject({
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3 Astra',
      provider: 'openai-codex',
      api: 'openai-codex-responses',
    });
  });
});
