import type { PoModelTiers } from '@agimon-ai/po-provider';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createProviderRoutes } from '../../../../../src/server/providerRoutes';

const auth = vi.hoisted(() => ({
  listProviders: vi.fn(),
  listModels: vi.fn(),
  logout: vi.fn(),
  startLogin: vi.fn(),
  getLogin: vi.fn(),
  answerLogin: vi.fn(),
  cancelLogin: vi.fn(),
  close: vi.fn(),
}));

vi.mock('../../../../../src/services/providerAuth', () => ({ createProviderAuth: () => auth }));

async function response(
  handler: ReturnType<typeof createProviderRoutes>,
  path: string,
  method = 'GET',
  body?: unknown,
) {
  const result = await handler.fetch(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: result.status, body: await result.json() };
}

beforeEach(() => {
  vi.resetAllMocks();
  auth.listProviders.mockResolvedValue([{ id: 'test' }]);
  auth.listModels.mockResolvedValue([{ value: 'test/model' }]);
  auth.logout.mockResolvedValue({ ok: true });
  auth.startLogin.mockResolvedValue({ ok: true, flow: { id: 'flow' } });
  auth.getLogin.mockReturnValue({ id: 'flow', status: 'running' });
  auth.answerLogin.mockReturnValue('answered');
  auth.cancelLogin.mockReturnValue({ id: 'flow', status: 'cancelled' });
});

describe('machineApi', () => {
  it('preserves model input capabilities', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    const models = [{ value: 'test/model', input: ['text', 'image'] }];
    auth.listModels.mockResolvedValueOnce(models);
    expect(await response(handler, '/models')).toEqual({ status: 200, body: { models } });
    handler.close();
  });
  it('maps provider logout outcomes to HTTP statuses', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(handler, '/providers/test%20provider', 'DELETE')).toEqual({
      status: 200,
      body: { ok: true },
    });
    expect(auth.logout).toHaveBeenCalledWith('test provider');
    auth.logout.mockResolvedValueOnce({ ok: false, code: 'unknown_provider', error: 'unknown' });
    expect(await response(handler, '/providers/missing', 'DELETE')).toEqual({
      status: 404,
      body: { error: 'unknown' },
    });
    auth.logout.mockResolvedValueOnce({ ok: false, code: 'runtime', error: 'failed' });
    expect(await response(handler, '/providers/test', 'DELETE')).toEqual({ status: 502, body: { error: 'failed' } });
    expect(await response(handler, '/providers/test', 'GET')).toEqual({
      status: 404,
      body: { error: 'Provider route not found.' },
    });
    handler.close();
  });

  it.each([null, [], {}, { providerId: 1, type: 'oauth' }, { providerId: 'test', type: 'password' }])(
    'rejects an invalid login body: %j',
    async (body) => {
      const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
      expect(await response(handler, '/logins', 'POST', body)).toEqual({
        status: 400,
        body: { error: 'A provider and supported login method are required.' },
      });
      expect(auth.startLogin).not.toHaveBeenCalled();
      handler.close();
    },
  );

  it('starts logins and maps provider and concurrency failures', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(handler, '/logins', 'POST', { providerId: 'test', type: 'oauth' })).toEqual({
      status: 201,
      body: { flow: { id: 'flow' } },
    });
    expect(auth.startLogin).toHaveBeenCalledWith('test', 'oauth', undefined);
    auth.startLogin.mockResolvedValueOnce({ ok: false, code: 'unknown_provider', error: 'missing' });
    expect(await response(handler, '/logins', 'POST', { providerId: 'bad', type: 'api_key' })).toEqual({
      status: 404,
      body: { error: 'missing' },
    });
    auth.startLogin.mockResolvedValueOnce({ ok: false, code: 'unsupported_method', error: 'unsupported' });
    expect(await response(handler, '/logins', 'POST', { providerId: 'test', type: 'api_key' })).toEqual({
      status: 400,
      body: { error: 'unsupported' },
    });
    handler.close();
  });

  it('uses a complete proxy caller stamp, not the login body, for remote devices', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    await handler.fetch(
      new Request('http://localhost/logins', {
        method: 'POST',
        headers: {
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': 'phone',
          'x-po-api-caller-step-up': 'verified',
        },
        body: JSON.stringify({ providerId: 'openrouter', type: 'oauth', remote: false }),
      }),
    );
    expect(auth.startLogin).toHaveBeenCalledWith('openrouter', 'oauth', true);
    await response(handler, '/logins', 'POST', { providerId: 'openrouter', type: 'oauth', remote: true });
    expect(auth.startLogin).toHaveBeenLastCalledWith('openrouter', 'oauth', undefined);
    handler.close();
  });

  it('starts every hosted login as remote, whatever the request says', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn(), remote: true });
    await response(handler, '/logins', 'POST', { providerId: 'test', type: 'oauth', remote: false });
    expect(auth.startLogin).toHaveBeenCalledWith('test', 'oauth', true);
    handler.close();
  });

  it('reads and sets the default model, only to a model a connected provider offers', async () => {
    let saved: string | undefined;
    const onChange = vi.fn();
    const store = { read: async () => saved, write: async (model: string) => void (saved = model) };
    const handler = createProviderRoutes({
      runtime: vi.fn(),
      onNotice: vi.fn(),
      onChange,
      defaultModel: async () => store,
    });
    expect(await response(handler, '/default-model')).toEqual({ status: 200, body: { model: null } });
    expect(await response(handler, '/default-model', 'PUT', { model: 'test/missing' })).toEqual({
      status: 400,
      body: { error: 'Choose a model from a connected provider.' },
    });
    expect(await response(handler, '/default-model', 'PUT', {})).toMatchObject({ status: 400 });
    expect(onChange).not.toHaveBeenCalled();
    expect(await response(handler, '/default-model', 'PUT', { model: 'test/model' })).toEqual({
      status: 200,
      body: { model: 'test/model' },
    });
    expect(onChange).toHaveBeenCalledOnce();
    expect(await response(handler, '/default-model')).toEqual({ status: 200, body: { model: 'test/model' } });
    handler.close();
    const without = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(without, '/default-model')).toMatchObject({ status: 404 });
    without.close();
  });
  it('pins only connected or already-pinned models, deduped in order', async () => {
    let saved: readonly string[] = ['gone/model'];
    const onChange = vi.fn();
    const store = { read: async () => saved, write: async (models: readonly string[]) => void (saved = models) };
    const handler = createProviderRoutes({
      runtime: vi.fn(),
      onNotice: vi.fn(),
      onChange,
      pinnedModels: async () => store,
    });
    expect(await response(handler, '/pinned-models')).toEqual({ status: 200, body: { models: ['gone/model'] } });
    expect(await response(handler, '/pinned-models', 'PUT', { models: 'test/model' })).toMatchObject({ status: 400 });
    expect(await response(handler, '/pinned-models', 'PUT', { models: [1] })).toMatchObject({ status: 400 });
    expect(await response(handler, '/pinned-models', 'PUT', { models: ['test/missing'] })).toEqual({
      status: 400,
      body: { error: 'Choose models from a connected provider: test/missing.' },
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(
      await response(handler, '/pinned-models', 'PUT', { models: ['test/model', 'gone/model', 'test/model'] }),
    ).toEqual({ status: 200, body: { models: ['test/model', 'gone/model'] } });
    expect(saved).toEqual(['test/model', 'gone/model']);
    expect(onChange).toHaveBeenCalledOnce();
    handler.close();
    const without = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(without, '/pinned-models')).toMatchObject({ status: 404 });
    without.close();
  });
  it('reads, sets and clears the default thinking level, only to a known level', async () => {
    let saved: string | undefined;
    const onChange = vi.fn();
    const store = { read: async () => saved, write: async (level: string | undefined) => void (saved = level) };
    const handler = createProviderRoutes({
      runtime: vi.fn(),
      onNotice: vi.fn(),
      onChange,
      defaultThinking: async () => store,
    });
    expect(await response(handler, '/default-thinking')).toEqual({ status: 200, body: { thinking: null } });
    expect(await response(handler, '/default-thinking', 'PUT', { thinking: 'huge' })).toMatchObject({ status: 400 });
    expect(await response(handler, '/default-thinking', 'PUT', {})).toMatchObject({ status: 400 });
    expect(onChange).not.toHaveBeenCalled();
    expect(await response(handler, '/default-thinking', 'PUT', { thinking: 'high' })).toEqual({
      status: 200,
      body: { thinking: 'high' },
    });
    expect(saved).toBe('high');
    expect(await response(handler, '/default-thinking', 'PUT', { thinking: null })).toEqual({
      status: 200,
      body: { thinking: null },
    });
    expect(saved).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);
    handler.close();
    const without = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(without, '/default-thinking')).toMatchObject({ status: 404 });
    without.close();
  });
  it('reads, sets and clears the default tier, only to a tier that lists models', async () => {
    let saved: string | undefined;
    const onChange = vi.fn();
    const store = { read: async () => saved, write: async (tier: string | undefined) => void (saved = tier) };
    const tiers: PoModelTiers = { strong: { models: ['test/model'] } };
    const handler = createProviderRoutes({
      runtime: vi.fn(),
      onNotice: vi.fn(),
      onChange,
      defaultTier: async () => store as never,
      modelTiers: async () => ({ read: async () => tiers, write: vi.fn() }),
    });
    expect(await response(handler, '/default-tier')).toEqual({ status: 200, body: { tier: null } });
    expect(await response(handler, '/default-tier', 'PUT', { tier: 'huge' })).toMatchObject({ status: 400 });
    expect(await response(handler, '/default-tier', 'PUT', {})).toMatchObject({ status: 400 });
    expect(await response(handler, '/default-tier', 'PUT', { tier: 'fast' })).toEqual({
      status: 400,
      body: { error: 'The fast tier lists no models yet.' },
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(await response(handler, '/default-tier', 'PUT', { tier: 'strong' })).toEqual({
      status: 200,
      body: { tier: 'strong' },
    });
    expect(saved).toBe('strong');
    expect(await response(handler, '/default-tier')).toEqual({ status: 200, body: { tier: 'strong' } });
    expect(await response(handler, '/default-tier', 'PUT', { tier: null })).toEqual({
      status: 200,
      body: { tier: null },
    });
    expect(saved).toBeUndefined();
    expect(onChange).toHaveBeenCalledTimes(2);
    handler.close();
    const without = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(without, '/default-tier')).toMatchObject({ status: 404 });
    without.close();
  });
  it('saves model tiers with compare-and-set and returns 409 on a stale write', async () => {
    let saved: PoModelTiers = { strong: { models: ['gone/model'] } };
    const onChange = vi.fn();
    const store = { read: async () => saved, write: async (tiers: PoModelTiers) => void (saved = tiers) };
    const handler = createProviderRoutes({
      runtime: vi.fn(),
      onNotice: vi.fn(),
      onChange,
      modelTiers: async () => store,
    });
    const empty = { models: [] };
    const initial = { fast: empty, standard: empty, strong: { models: ['gone/model'] } };
    expect(await response(handler, '/model-tiers')).toEqual({ status: 200, body: { tiers: initial } });
    const next = {
      fast: { models: ['test/model:low'], thinking: 'minimal' },
      strong: { models: ['gone/model', 'test/model'] },
    };
    expect(await response(handler, '/model-tiers', 'PUT', { tiers: { huge: empty }, expected: initial })).toMatchObject(
      {
        status: 400,
      },
    );
    expect(
      await response(handler, '/model-tiers', 'PUT', {
        tiers: { fast: { models: ['a/b', 'a/b'] } },
        expected: initial,
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await response(handler, '/model-tiers', 'PUT', {
        tiers: { fast: { models: Array.from({ length: 9 }, (_, i) => `test/m${i}`) } },
        expected: initial,
      }),
    ).toMatchObject({ status: 400 });
    expect(
      await response(handler, '/model-tiers', 'PUT', {
        tiers: { fast: { models: ['test/missing'] } },
        expected: initial,
      }),
    ).toEqual({ status: 400, body: { error: 'Choose models from a connected provider: test/missing.' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(await response(handler, '/model-tiers', 'PUT', { tiers: next, expected: initial })).toEqual({
      status: 200,
      body: { tiers: { fast: next.fast, standard: empty, strong: next.strong } },
    });
    expect(onChange).toHaveBeenCalledOnce();
    // The same write again carries a stale snapshot.
    expect(await response(handler, '/model-tiers', 'PUT', { tiers: next, expected: initial })).toEqual({
      status: 409,
      body: {
        error: 'Model tiers changed. Reload and try again.',
        tiers: { fast: next.fast, standard: empty, strong: next.strong },
      },
    });
    expect(onChange).toHaveBeenCalledOnce();
    handler.close();
    const without = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(without, '/model-tiers')).toMatchObject({ status: 404 });
    without.close();
  });
  it('lets only local callers or a stepped-up remote owner write model tiers', async () => {
    const store = { read: async () => ({}), write: vi.fn() };
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn(), modelTiers: async () => store });
    const put = (headers: Record<string, string>) =>
      handler.fetch(
        new Request('http://localhost/model-tiers', {
          method: 'PUT',
          headers,
          body: JSON.stringify({ tiers: { fast: { models: ['test/model'] } }, expected: {} }),
        }),
      );
    const remote = { 'x-po-api-caller-locality': 'remote', 'x-po-api-caller-device-id': 'device' };
    expect(
      (await put({ ...remote, 'x-po-api-caller-access': 'member', 'x-po-api-caller-step-up': 'verified' })).status,
    ).toBe(403);
    expect(
      (await put({ ...remote, 'x-po-api-caller-access': 'owner', 'x-po-api-caller-step-up': 'unavailable' })).status,
    ).toBe(403);
    expect(
      (await put({ ...remote, 'x-po-api-caller-access': 'owner', 'x-po-api-caller-step-up': 'verified' })).status,
    ).toBe(200);
    expect((await put({ 'x-po-api-caller-locality': 'local', 'x-po-api-caller-step-up': 'not-required' })).status).toBe(
      200,
    );
    expect((await put({})).status).toBe(403);
    expect(store.write).toHaveBeenCalledTimes(2);
    handler.close();
  });
  it('advertises the admitted polling cadence on every HTTP-only login response', async () => {
    const options = { runtime: vi.fn(), onNotice: vi.fn(), remote: true, pollIntervalMs: 1000 };
    const handler = createProviderRoutes(options);
    try {
      expect(await response(handler, '/logins', 'POST', { providerId: 'test', type: 'oauth' })).toEqual({
        status: 201,
        body: { flow: { id: 'flow', pollIntervalMs: 1000 } },
      });
      expect(await response(handler, '/logins/flow')).toEqual({
        status: 200,
        body: { flow: { id: 'flow', status: 'running', pollIntervalMs: 1000 } },
      });
      expect(await response(handler, '/logins/flow/answer', 'POST', { promptId: 'prompt', value: 'answer' })).toEqual({
        status: 200,
        body: { flow: { id: 'flow', status: 'running', pollIntervalMs: 1000 } },
      });
      expect(await response(handler, '/logins/flow', 'DELETE')).toEqual({
        status: 200,
        body: { flow: { id: 'flow', status: 'cancelled', pollIntervalMs: 1000 } },
      });
      expect(auth.getLogin()).not.toHaveProperty('pollIntervalMs');
    } finally {
      handler.close();
    }
  });
  it('reads, answers, and cancels a flow only while it exists', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    expect(await response(handler, '/logins/flow')).toEqual({
      status: 200,
      body: { flow: { id: 'flow', status: 'running' } },
    });
    expect(await response(handler, '/logins/flow/answer', 'POST', { promptId: 'prompt', value: 'secret' })).toEqual({
      status: 200,
      body: { flow: { id: 'flow', status: 'running' } },
    });
    expect(auth.answerLogin).toHaveBeenCalledWith('flow', 'prompt', 'secret');
    auth.answerLogin.mockReturnValueOnce('not_waiting');
    expect(await response(handler, '/logins/flow/answer', 'POST', { promptId: 'prompt', value: 'late' })).toEqual({
      status: 409,
      body: { error: 'Login is no longer waiting for this answer.' },
    });
    expect(await response(handler, '/logins/flow', 'DELETE')).toEqual({
      status: 200,
      body: { flow: { id: 'flow', status: 'cancelled' } },
    });
    auth.getLogin.mockReturnValueOnce(undefined);
    expect(await response(handler, '/logins/missing')).toEqual({
      status: 404,
      body: { error: 'Login flow not found.' },
    });
    handler.close();
  });

  it.each([null, [], {}, { promptId: 1, value: 'yes' }, { promptId: 'prompt', value: 1 }])(
    'rejects an invalid login answer: %j',
    async (body) => {
      const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
      expect(await response(handler, '/logins/flow/answer', 'POST', body)).toEqual({
        status: 400,
        body: { error: 'A prompt ID and answer are required.' },
      });
      expect(auth.answerLogin).not.toHaveBeenCalled();
      handler.close();
    },
  );

  it('reports invalid JSON and provider failures without leaking exceptions', async () => {
    const handler = createProviderRoutes({ runtime: vi.fn(), onNotice: vi.fn() });
    const invalid = await handler.fetch(new Request('http://localhost/logins', { method: 'POST', body: '{' }));
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ error: expect.any(String) });
    auth.listProviders.mockRejectedValueOnce(new Error('provider unavailable'));
    expect(await response(handler, '/providers')).toEqual({ status: 502, body: { error: 'provider unavailable' } });
    auth.listModels.mockRejectedValueOnce('runtime failed');
    expect(await response(handler, '/models')).toEqual({ status: 502, body: { error: 'runtime failed' } });
    expect(await response(handler, '/elsewhere')).toEqual({
      status: 404,
      body: { error: 'Provider route not found.' },
    });
    handler.close();
  });
});
