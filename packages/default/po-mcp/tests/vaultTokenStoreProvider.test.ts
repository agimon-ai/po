import { type AuthEntry, CoordinatedAuthProvider, McpOAuthProvider } from '@agimon-ai/po-mcp-proxy';
import { createVaultBroker, type Vault } from '@agimon-ai/po-vault';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { InsufficientScopeError } from '@modelcontextprotocol/client';
import { expect, it, vi } from 'vitest';

import { MCP_OAUTH_NAMESPACE, VaultTokenStore } from '../src/services/vaultTokenStore';

const url = 'https://provider.test/mcp';
const issuer = 'https://issuer.test';
function grant(token: string): AuthEntry {
  return {
    serverUrl: url,
    tokens: { issuer, access_token: token, token_type: 'Bearer', refresh_token: token + '-rotate' },
  };
}

// Separate host adapters and brokers backed by the same synthetic account lease authority.
function host(account: Vault, id: string) {
  const selection = { profile: { id }, generation: 1 };
  const broker = createVaultBroker({ ...account, status: () => ({ backend: 'account' }) });
  const vault = broker.session(
    async () => selection,
    () => {},
  ).mcp;
  const store = new VaultTokenStore(vault, { api: 'user' });
  return { store, selection, vault };
}
async function signIn(store: VaultTokenStore, token: string) {
  const draft = await store.beginLogin('api', url);
  await draft.write('api', { ...grant(token), codeVerifier: 'scratch' });
  await draft.commit();
}
function provider() {
  const redemptions: string[] = [];
  const refresh = (store: VaultTokenStore, lost = false) =>
    store.withRefresh('api', url, async (handle) => {
      const current = await handle.read('api');
      if (current?.tokens?.access_token !== 'shared') return;
      await handle.beforeRefresh!();
      redemptions.push(current.tokens.refresh_token!);
      if (lost) throw new Error('lost response');
      await handle.write('api', grant('rotated'));
    });
  return { refresh, redemptions };
}

it('shares inherited redemption across hosts, then isolates sign-ins, switch-back and targeted removal', async () => {
  const account = createMemoryVault();
  const first = host(account, 'default').store;
  const { store: second, selection } = host(account, 'work');
  await signIn(first, 'shared');
  const inherited = await second.preview('api', url);
  expect(inherited).toMatchObject({ environmentId: 'default', holder: 'account' });
  await expect(second.remove('api', url, inherited!)).rejects.toMatchObject({ code: 'denied' });
  const { refresh, redemptions } = provider();
  const attempts = await Promise.allSettled([refresh(first), refresh(second)]);
  for (const attempt of attempts)
    if (attempt.status === 'rejected') expect(attempt.reason).toMatchObject({ code: 'conflict' });
  expect(redemptions).toEqual(['shared-rotate']);
  expect(await second.read('api')).toEqual(grant('rotated'));
  await signIn(second, 'independent');
  const old = await second.preview('api', url);
  expect(await first.read('api')).toEqual(grant('rotated'));
  selection.profile.id = 'default';
  selection.generation++;
  expect(await second.read('api')).toEqual(grant('rotated'));
  selection.profile.id = 'work';
  selection.generation++;
  expect(await second.read('api')).toEqual(grant('independent'));
  await expect(second.remove('api', url, old!)).rejects.toMatchObject({ code: 'conflict' });
  await second.remove('api', url, (await second.preview('api', url))!);
  expect(await second.read('api')).toEqual(grant('rotated'));
});

it('replaces Default for existing and future inheritors without replacing a named override', async () => {
  const account = createMemoryVault();
  const shared = host(account, 'default').store;
  const work = host(account, 'work').store;
  const personal = host(account, 'personal').store;
  await signIn(shared, 'original');
  await signIn(work, 'independent');
  expect(await personal.read('api')).toEqual(grant('original'));

  await signIn(shared, 'replacement');
  expect(await work.read('api')).toEqual(grant('independent'));
  expect(await personal.read('api')).toEqual(grant('replacement'));
  expect(await host(account, 'future').store.read('api')).toEqual(grant('replacement'));
});

it('keeps uncertain redemption fenced after host restart until fresh sign-in', async () => {
  const account = createMemoryVault();
  const first = host(account, 'default').store;
  await signIn(first, 'shared');
  const { refresh, redemptions } = provider();
  const uncertain = vi.fn();
  const sessionStore = new VaultTokenStore(
    host(account, 'default').vault,
    { api: 'user' },
    { onRefreshUncertain: uncertain },
  );
  await expect(refresh(sessionStore, true)).rejects.toThrow('lost response');
  expect(uncertain).toHaveBeenCalledWith('api');
  const restarted = host(account, 'default').store;
  await expect(refresh(restarted)).rejects.toMatchObject({ code: 'uncertain' });
  expect(redemptions).toEqual(['shared-rotate']);
  await signIn(restarted, 'recovered');
  expect(await first.read('api')).toEqual(grant('recovered'));
});

it('never publishes cancelled, stale, redirected or superseded callbacks', async () => {
  const account = createMemoryVault();
  const { store, selection, vault } = host(account, 'default');
  await signIn(store, 'active');
  const forced = new VaultTokenStore(vault, { api: 'user' }, { forceLogin: true });
  expect(await forced.read('api')).toBeUndefined();
  const controller = new AbortController();
  const draft = await forced.beginLogin('api', url, controller.signal);
  const complete = {
    ...grant('unpublished'),
    clientInformation: { issuer, client_id: 'synthetic' },
    discoveryState: { authorizationServerUrl: issuer },
    verifiedIdentity: { issuer, subject: 'unpublished' },
    codeVerifier: 'pkce',
  };
  await draft.write('api', complete);
  expect(await draft.read('api')).toEqual(complete);
  expect(await host(account, 'default').store.read('api')).toEqual(grant('active'));
  controller.abort();
  const restarted = host(account, 'default').store;
  await expect(draft.assertCurrent()).rejects.toThrow();
  await expect(draft.commit()).rejects.toThrow();
  expect(await restarted.read('api')).toEqual(grant('active'));
  const stale = await store.beginLogin('api', url);
  await stale.write('api', grant('stale'));
  selection.generation++;
  await expect(stale.commit()).rejects.toThrow();
  const changed = 'https://elsewhere.test/mcp';
  expect(await store.preview('api', changed)).toBeUndefined();
  const redirected = await store.beginLogin('api', changed);
  await redirected.write('api', grant('wrong-url'));
  await expect(redirected.commit()).rejects.toThrow();
  expect(await store.read('api')).toEqual(grant('active'));
  const older = await store.beginLogin('api', url);
  await older.write('api', grant('late'));
  await signIn(store, 'latest');
  await expect(older.assertCurrent()).rejects.toThrow();
  await expect(older.commit()).rejects.toThrow();
  expect(await store.read('api')).toEqual(grant('latest'));
});

it('preserves ambiguous legacy credentials without using or clearing them', async () => {
  const account = createMemoryVault();
  const legacy = { serverUrl: url, tokens: { access_token: 'legacy', token_type: 'Bearer' } };
  await account.put(MCP_OAUTH_NAMESPACE, 'user/api', legacy);
  const { store } = host(account, 'default');
  expect(await store.read('api')).toBeUndefined();
  await expect(store.clear('api')).rejects.toThrow();
  await expect(store.write('api', grant('new'))).rejects.toThrow();
  expect((await account.get(MCP_OAUTH_NAMESPACE, 'user/api'))?.value).toEqual(legacy);
});

it('drives SDK registration, PKCE, callback and a single inherited refresh through the proxy', async () => {
  const account = createMemoryVault();
  const first = host(account, 'default').store;
  const second = host(account, 'work').store;
  function client(store: VaultTokenStore) {
    return new CoordinatedAuthProvider(
      new McpOAuthProvider({
        store,
        serverName: 'api',
        serverUrl: url,
        verifyIdentity: async () => ({ issuer, subject: 'verified' }),
        callbackServer: {
          getPort: () => undefined,
          listen: async (port) => port,
          reserve: async () => {},
          cancel: () => {},
          waitForCallback: async (state) => ({ code: 'synthetic', state, iss: issuer }),
        },
        onAuthorizationUrl: async (target) => {
          expect(target.searchParams.get('code_challenge')).toBeTruthy();
          expect(await second.read('api')).toBeUndefined();
        },
      }),
      url,
    );
  }
  const exchanges: string[] = [];
  const fake: typeof fetch = async (input, init) => {
    const endpoint = new URL(input instanceof Request ? input.url : input);
    if (endpoint.pathname.startsWith('/.well-known/oauth-protected-resource'))
      return Response.json({ resource: url, authorization_servers: [issuer] });
    if (endpoint.pathname === '/.well-known/oauth-authorization-server')
      return Response.json({
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        registration_endpoint: issuer + '/register',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
      });
    if (endpoint.href === issuer + '/register' && typeof init?.body === 'string')
      return Response.json({ ...JSON.parse(init.body), client_id: 'client' }, { status: 201 });
    if (endpoint.href === issuer + '/token' && init?.body instanceof URLSearchParams) {
      const form = init.body;
      const flow = form.get('grant_type')!;
      exchanges.push(flow);
      if (flow === 'authorization_code') expect(form.get('code_verifier')).toBeTruthy();
      else expect(form.get('refresh_token')).toBe('rotate');
      return Response.json({
        token_type: 'Bearer',
        access_token: flow,
        refresh_token: 'rotate',
        expires_in: flow === 'authorization_code' ? 1 : 3600,
      });
    }
    return new Response(null, { status: 404 });
  };
  vi.stubGlobal('fetch', fake);
  try {
    const a = client(first),
      b = client(second);
    await a.recover(new InsufficientScopeError({ requiredScope: 'read' }));
    expect((await second.read('api'))?.codeVerifier).toBeUndefined();
    expect(await second.preview('api', url)).toMatchObject({
      environmentId: 'default',
      verifiedIdentity: { issuer, subject: 'verified' },
    });
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2000);
    const attempts = await Promise.allSettled([a.token(), b.token()]);
    expect(attempts).toContainEqual({ status: 'fulfilled', value: 'refresh_token' });
    expect(exchanges).toEqual(['authorization_code', 'refresh_token']);
    expect(await b.token()).toBe('refresh_token');
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
