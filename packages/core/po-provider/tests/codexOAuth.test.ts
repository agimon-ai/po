import { createHash, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { Credential } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { Base64Url } from 'effect/encoding';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CODEX_PROVIDER_ID,
  createProviderCapabilities,
  isPoFeatureAuthError,
  PO_CODEX_CONNECTOR_SCOPES,
} from '../src/schemas/featureAuth';
import { codexFeatureAuth, codexFeatureStatus, registerCodexOAuth } from '../src/services/codexOAuth';

const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeAuthPath(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'po-codex-oauth-'));
  tempDirs.push(dir);
  return path.join(dir, 'auth.json');
}

const testAuthStore = {
  async read(authPath: string): Promise<Record<string, Credential>> {
    try {
      return JSON.parse(await fs.readFile(authPath, 'utf8')) as Record<string, Credential>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
  },
  async write(authPath: string, entries: Record<string, Credential>): Promise<void> {
    await fs.writeFile(authPath, JSON.stringify(entries, null, 2));
  },
};

describe('createProviderCapabilities', () => {
  it('retains each active requester across duplicate sessions and isolates hosts and providers', () => {
    const changed = vi.fn();
    const caps = createProviderCapabilities(changed);
    const providerId = CODEX_PROVIDER_ID;
    const search = { pluginId: 'search', capability: 'connectors' };
    const voice = { pluginId: 'voice', capability: 'connectors' };
    const scopes = [...PO_CODEX_CONNECTOR_SCOPES].sort();
    expect(caps.requestsFor(providerId)).toEqual([]);
    const first = caps.requestScopes(providerId, scopes, search);
    const second = caps.requestScopes(providerId, [...PO_CODEX_CONNECTOR_SCOPES, scopes[0]!], search);
    const beforeVoice = caps.requestsFor(providerId);
    const last = caps.requestScopes(providerId, scopes, voice);
    first();
    first();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(beforeVoice).toEqual([{ ...search, providerId, scopes }]);
    expect(caps.requestsFor(providerId)).toEqual([...beforeVoice, { ...voice, providerId, scopes }]);
    expect(caps.requestsFor('openai')).toEqual([]);
    expect(createProviderCapabilities().requestsFor(providerId)).toEqual([]);
    second();
    expect(caps.requestsFor(providerId)).toEqual([{ ...voice, providerId, scopes }]);
    expect(caps.scopesFor(providerId)).toEqual(scopes);
    last();
    expect(changed).toHaveBeenCalledTimes(4);
    expect(caps.requestsFor(providerId)).toEqual([]);
    expect(caps.scopesFor(providerId)).toEqual([]);
  });

  it('rejects malformed scopes without registering a partial request', () => {
    const caps = createProviderCapabilities();
    for (const invalid of ['', 'read invoke', 'read\n', '"', '\\']) {
      expect(() =>
        caps.requestScopes(CODEX_PROVIDER_ID, ['read', invalid], { pluginId: 'search', capability: 'connectors' }),
      ).toThrow('Invalid OAuth scope');
    }
    expect(caps.requestsFor(CODEX_PROVIDER_ID)).toEqual([]);
  });

  it('deduplicates, reference-counts, and disposes requested scopes', () => {
    const caps = createProviderCapabilities();
    expect(caps.scopesFor(CODEX_PROVIDER_ID)).toEqual([]);

    const d1 = caps.requestScopes(CODEX_PROVIDER_ID, PO_CODEX_CONNECTOR_SCOPES, {
      pluginId: 'search',
      capability: 'connectors',
    });
    const d2 = caps.requestScopes(CODEX_PROVIDER_ID, ['api.connectors.read', 'api.voice'], {
      pluginId: 'voice',
      capability: 'voice',
    });
    expect(caps.scopesFor(CODEX_PROVIDER_ID)).toEqual(['api.connectors.invoke', 'api.connectors.read', 'api.voice']);

    d1();
    d1(); // idempotent
    expect(caps.scopesFor(CODEX_PROVIDER_ID)).toEqual(['api.connectors.read', 'api.voice']);

    d2();
    expect(caps.scopesFor(CODEX_PROVIDER_ID)).toEqual([]);
  });
});

describe('registerCodexOAuth', () => {
  it('does not open a listener or prompt when cancelled during PKCE generation', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    const listenForCode = vi.fn(async () => ({ code: Promise.resolve('synthetic'), close: vi.fn() }));
    registerCodexOAuth({ registerProvider }, { listenForCode, timingSafeEqual });
    const caller = new AbortController();
    const onAuth = vi.fn();
    const onPrompt = vi.fn(async () => '');
    const login = registerProvider.mock.calls[0]![1]!.oauth!.login({
      signal: caller.signal,
      onAuth,
      onPrompt,
      onDeviceCode: vi.fn(),
      onSelect: vi.fn(),
    });
    caller.abort();
    await expect(login).rejects.toBe(caller.signal.reason);
    expect(listenForCode).not.toHaveBeenCalled();
    expect(onAuth).not.toHaveBeenCalled();
    expect(onPrompt).not.toHaveBeenCalled();
  });

  it('checks the full listener state and rejects duplicate pasted state before exchange', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected exchange'));
    const close = vi.fn();
    let pasted = '';
    registerCodexOAuth(
      { registerProvider },
      {
        timingSafeEqual,
        listenForCode: async ({ state, matchesState, redirectUri }) => {
          expect(matchesState(state)).toBe(true);
          expect(matchesState(null)).toBe(false);
          expect(matchesState(state.slice(1))).toBe(false);
          expect(matchesState('!' + state.slice(1))).toBe(false);
          expect(matchesState(state.slice(0, -1) + '!')).toBe(false);
          pasted = redirectUri + '?code=synthetic&state=' + state + '&state=' + state;
          return { code: new Promise<string>(() => {}), close };
        },
      },
    );
    const oauth = registerProvider.mock.calls[0]![1]!.oauth!;
    await expect(
      oauth.login({
        onAuth: vi.fn(),
        onPrompt: async () => pasted,
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      }),
    ).rejects.toThrow('The sign-in address is invalid.');
    expect(fetch).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it('freezes the exact request per login and preserves request history through refresh', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    const active: string[] = [];
    registerCodexOAuth({ registerProvider }, { requestedScopes: () => active, timingSafeEqual });
    const oauth = registerProvider.mock.calls[0]![1]!.oauth!;
    const payload = Base64Url.encode(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'abc' } }));
    const access_token = 'header.' + payload + '.signature';
    const token = { access_token, refresh_token: 'synthetic', expires_in: 3600 };
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(Response.json(token))
      .mockResolvedValueOnce(Response.json({ ...token, scope: 'openid api.connectors.read' }))
      .mockResolvedValueOnce(Response.json({ ...token, refresh_token: 'renewed' }));
    const base = ['openid', 'profile', 'email', 'offline_access'];
    const challenges: string[] = [];
    const states = new Set<string>();
    const login = (expected: string[]) => {
      let state: string | null = null;
      return oauth.login({
        onAuth: ({ url }) => {
          const query = new URL(url).searchParams;
          state = query.get('state');
          expect(state).toMatch(/^[A-Za-z0-9_-]{43}$/);
          states.add(state!);
          challenges.push(query.get('code_challenge')!);
          expect(query.has('code_verifier')).toBe(false);
          expect(query.get('scope')).toBe(expected.join(' '));
          expect(query.get('code_challenge_method')).toBe('S256');
          active.splice(0, active.length, ...PO_CODEX_CONNECTOR_SCOPES, 'openid', 'api.connectors.invoke');
        },
        onPrompt: async () => 'http://localhost/auth/callback?state=' + state + '&code=synthetic',
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      });
    };
    const first = await login(base);
    expect(first.poScopes).toEqual(base);
    const scopes = [...base, ...PO_CODEX_CONNECTOR_SCOPES];
    const second = await login(scopes);
    expect(second.poScopes).toEqual(scopes);
    expect(states.size).toBe(2);
    expect(new Set(challenges).size).toBe(2);
    for (const [index, challenge] of challenges.entries()) {
      const body = fetch.mock.calls[index]![1]!.body as URLSearchParams;
      const verifier = body.get('code_verifier')!;
      expect(verifier).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(challenge).toBe(createHash('sha256').update(verifier).digest('base64url'));
    }
    const refreshed = await oauth.refreshToken(second, new AbortController().signal);
    expect(refreshed).toMatchObject({ refresh: 'renewed', poScopes: scopes });
    const entries = { [CODEX_PROVIDER_ID]: { ...refreshed, type: 'oauth' as const } };
    const modelRuntime = { isUsingSubscription: () => true, getAuth: vi.fn() };
    const options = { modelRuntime, authPath: 'unused', readAuthFile: async () => entries };
    expect(await codexFeatureStatus(options)).toBe('missing_scope');
    active.length = 0;
    const reader = codexFeatureAuth({ ...options, requiredScopes: () => active });
    active.push(...PO_CODEX_CONNECTOR_SCOPES);
    await expect(reader.getAuth()).rejects.toMatchObject({ authFailure: { missingScopes: ['api.connectors.invoke'] } });
    expect(modelRuntime.getAuth).not.toHaveBeenCalled();
  });

  it('overrides only OAuth on openai-codex with isSubscription true and keeps models intact', async () => {
    const authPath = await makeAuthPath();
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    const modelsBefore = runtime.getModels(CODEX_PROVIDER_ID).length;
    expect(modelsBefore).toBeGreaterThan(0);

    registerCodexOAuth(runtime);

    const provider = runtime.getProvider(CODEX_PROVIDER_ID);
    expect(provider?.auth.oauth?.isSubscription).toBe(true);
    expect(runtime.getModels(CODEX_PROVIDER_ID).length).toBe(modelsBefore);
  });

  it.each(['caller', 'deadline', 'http'] as const)(
    'waits for token response cleanup on %s without changing the outcome',
    async (outcome) => {
      const caller = new AbortController();
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
      const callerReason = new Error('Caller cancelled');
      const deadlineReason = new DOMException('Token exchange deadline', 'TimeoutError');
      let rejectCleanup!: (reason: Error) => void;
      const cleanup = new Promise<void>((_resolve, reject) => {
        rejectCleanup = reject;
      });
      const cancel = vi.fn(() => cleanup);
      const body = new ReadableStream({ cancel });
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { status: outcome === 'http' ? 403 : 200 }));
      const close = vi.fn();
      const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
      registerCodexOAuth(
        { registerProvider },
        {
          timingSafeEqual,
          listenForCode: async () => ({ code: Promise.resolve('synthetic'), close }),
        },
      );
      const oauth = registerProvider.mock.calls[0]![1]!.oauth!;
      const result = oauth.login({
        signal: caller.signal,
        onAuth: vi.fn(),
        onPrompt: () => new Promise(() => {}),
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      });
      const rejection =
        outcome === 'http'
          ? expect(result).rejects.toMatchObject({
              message: 'OpenAI Codex sign-in was rejected (HTTP 403). Sign in again.',
            })
          : expect(result).rejects.toBe(outcome === 'caller' ? callerReason : deadlineReason);
      try {
        await vi.waitFor(() =>
          expect(outcome === 'http' ? cancel.mock.calls.length : body.locked).toBe(outcome === 'http' ? 1 : true),
        );
        if (outcome !== 'caller') deadline.abort(deadlineReason);
        caller.abort(callerReason);
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(timeout).toHaveBeenCalledWith(30_000);
        expect(close).not.toHaveBeenCalled();
      } finally {
        rejectCleanup(new Error('Private cleanup detail'));
        await rejection;
      }
      expect(body.locked).toBe(false);
      expect(close).toHaveBeenCalledOnce();
    },
  );

  it('masks malformed token bodies without repeating the exchange', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    registerCodexOAuth({ registerProvider }, { timingSafeEqual });
    const oauth = registerProvider.mock.calls[0]?.[1]?.oauth;
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('private token body'));
    let state: string | null = null;
    const error = await oauth!
      .login({
        onAuth: ({ url }) => {
          state = new URL(url).searchParams.get('state');
        },
        onPrompt: async () => `http://localhost/auth/callback?state=${state}&code=synthetic`,
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      })
      .catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'OpenAI Codex sign-in returned an invalid token response.');
    expect(error).not.toHaveProperty('cause');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('fails closed when timingSafeEqual is omitted without opening listener, auth, or prompt', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    const listenForCode = vi.fn(async () => ({ code: Promise.resolve('synthetic'), close: vi.fn() }));
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected exchange'));
    registerCodexOAuth({ registerProvider }, { listenForCode });
    const onAuth = vi.fn();
    const onPrompt = vi.fn(async () => '');
    await expect(
      registerProvider.mock.calls[0]![1]!.oauth!.login({
        onAuth,
        onPrompt,
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      }),
    ).rejects.toThrow('OpenAI Codex sign-in requires host-native timingSafeEqual.');
    expect(listenForCode).not.toHaveBeenCalled();
    expect(onAuth).not.toHaveBeenCalled();
    expect(onPrompt).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses injected timingSafeEqual for both listener and manual redirects', async () => {
    const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected exchange'));
    const compare = vi.fn((left: Uint8Array, right: Uint8Array) => timingSafeEqual(left, right));
    let pasted = '';
    registerCodexOAuth(
      { registerProvider },
      {
        timingSafeEqual: compare,
        listenForCode: async ({ state, matchesState, parseRedirect, redirectUri }) => {
          expect(matchesState(state)).toBe(true);
          expect(parseRedirect(new URL(`${redirectUri}?code=cb&state=${state}`))).toBe('cb');
          expect(() => parseRedirect(new URL(`${redirectUri}?code=cb&state=!${state.slice(1)}`))).toThrow(
            'The sign-in address does not match this attempt.',
          );
          pasted = `${redirectUri}?code=manual&state=!${state.slice(1)}`;
          return { code: new Promise<string>(() => {}), close: vi.fn() };
        },
      },
    );
    await expect(
      registerProvider.mock.calls[0]![1]!.oauth!.login({
        onAuth: vi.fn(),
        onPrompt: async () => pasted,
        onDeviceCode: vi.fn(),
        onSelect: vi.fn(),
      }),
    ).rejects.toThrow('The sign-in address does not match this attempt.');
    expect(compare).toHaveBeenCalledTimes(4);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('fails closed when timingSafeEqual throws or returns a non-boolean truthy value', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected exchange'));
    for (const bad of [
      () => {
        throw new Error('boom');
      },
      () => 1 as unknown as boolean,
    ]) {
      const registerProvider = vi.fn<ModelRuntime['registerProvider']>();
      registerCodexOAuth({ registerProvider }, { timingSafeEqual: bad });
      let state = '';
      await expect(
        registerProvider.mock.calls[0]![1]!.oauth!.login({
          onAuth: ({ url }) => {
            state = new URL(url).searchParams.get('state') ?? '';
          },
          onPrompt: async () => `http://localhost/auth/callback?state=${state}&code=synthetic`,
          onDeviceCode: vi.fn(),
          onSelect: vi.fn(),
        }),
      ).rejects.toThrow('The sign-in address does not match this attempt.');
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('codexFeatureAuth and codexFeatureStatus', () => {
  it('returns ready and resolves auth when openai-codex has required scopes', async () => {
    const authPath = await makeAuthPath();
    await fs.writeFile(
      authPath,
      JSON.stringify({
        [CODEX_PROVIDER_ID]: {
          type: 'oauth',
          access: 'codex-token',
          refresh: 'codex-refresh',
          expires: Date.now() + 3_600_000,
          poScopes: ['openid', 'profile', 'email', 'offline_access', ...PO_CODEX_CONNECTOR_SCOPES],
        },
      }),
    );
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    registerCodexOAuth(runtime);
    await runtime.refresh({ allowNetwork: false, providers: [CODEX_PROVIDER_ID] });

    expect(await codexFeatureStatus({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read })).toBe(
      'ready',
    );
    const source = codexFeatureAuth({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read });
    expect(source.available()).toBe(true);
    expect(await source.getAuth()).toMatchObject({ auth: { apiKey: 'codex-token' } });
  });

  it('throws missing_scope when openai-codex lacks connector scopes and no legacy reader exists', async () => {
    const authPath = await makeAuthPath();
    await fs.writeFile(
      authPath,
      JSON.stringify({
        [CODEX_PROVIDER_ID]: {
          type: 'oauth',
          access: 'codex-only-token',
          refresh: 'codex-refresh',
          expires: Date.now() + 3_600_000,
        },
      }),
    );
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    registerCodexOAuth(runtime);
    await runtime.refresh({ allowNetwork: false, providers: [CODEX_PROVIDER_ID] });

    expect(await codexFeatureStatus({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read })).toBe(
      'missing_scope',
    );
    const source = codexFeatureAuth({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read });
    const caught = await source.getAuth().catch((error: unknown) => error);
    expect(isPoFeatureAuthError(caught)).toBe(true);
    if (isPoFeatureAuthError(caught)) {
      expect(caught.authFailure.kind).toBe('missing_scope');
      expect(caught.authFailure.providerId).toBe(CODEX_PROVIDER_ID);
      expect(caught.authFailure.missingScopes).toEqual([...PO_CODEX_CONNECTOR_SCOPES]);
    }
  });

  it('returns signed_out and undefined when not signed in', async () => {
    const authPath = await makeAuthPath();
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false });
    registerCodexOAuth(runtime);

    expect(await codexFeatureStatus({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read })).toBe(
      'signed_out',
    );
    const source = codexFeatureAuth({ modelRuntime: runtime, authPath, readAuthFile: testAuthStore.read });
    expect(source.available()).toBe(false);
    expect(await source.getAuth()).toBeUndefined();
  });
});
