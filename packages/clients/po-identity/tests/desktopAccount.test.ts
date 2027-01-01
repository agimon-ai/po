import { createHash } from 'node:crypto';

import { archiveIntegrity } from '@agimon-ai/po-core/verifiedArchive';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createCloudAccount, DEFAULT_CLOUD_ISSUER, resolveCloudIssuer } from '../src/services/desktopAccount';
import type { CloudAccountRunEffect, CloudAccountStore } from '../src/services/desktopAccount/type';

const ISSUER = 'https://cloud.example';
const PROXY = { url: 'http://127.0.0.1:7533', cloudKey: 'launch-key' };
const defaultRunEffect: CloudAccountRunEffect = (effect, options) => Effect.runPromise(effect, options);

/** The host's encrypted store, as the one opaque value it holds. */
function memoryStore(): CloudAccountStore & { value: string | undefined } {
  return {
    value: undefined,
    async load() {
      return this.value;
    },
    async save(value) {
      this.value = value;
    },
    async clear() {
      this.value = undefined;
    },
    async clearIfMatches(expected) {
      if (!this.value || JSON.parse(this.value).recordId !== expected) return false;
      this.value = undefined;
      return true;
    },
  };
}

interface Call {
  method: string;
  redirect?: RequestRedirect;
  url: string;
  headers: Record<string, string>;
  body?: unknown;
}

const COOKIE = '__Secure-better-auth.session_token=abc.sig';
const SESSION = {
  userId: 'user',
  email: 'person@example.com',
  org: 'org-1',
  orgName: 'Home',
  orgs: [{ org: 'org-1', name: 'Home' }],
};
const SIGNED_OUT = { verification: 'signed_out', signedIn: false, verified: true, offline: false };

/** A fake identity home plus a fake loopback proxy, recording every request. */
function fakeNetwork(cloud?: boolean) {
  const calls: Call[] = [];
  /** What the next device/token poll answers: the browser has not answered, allowed, denied, or asks to slow down. */
  let answer: 'pending' | 'allowed' | 'denied' | 'slow_down' | 'expired' = 'pending';
  let bootstrap: (() => Response | Promise<Response>) | undefined;
  let signOut: ((signal: AbortSignal | null | undefined) => Promise<Response>) | undefined;
  let proxyHost: unknown;
  let proxyCredential: unknown;
  const fetch = (async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body = typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({ method: init.method ?? 'GET', redirect: init.redirect, url: url.href, headers, body });
    if (url.origin === ISSUER) {
      if (headers.origin !== 'po://') return Response.json({ message: 'Invalid origin' }, { status: 403 });
      if (url.pathname === '/api/auth/device/code') {
        if (body?.client_id !== 'po-desktop') return Response.json({ error: 'invalid_client' }, { status: 400 });
        return Response.json({
          device_code: 'device-secret',
          user_code: 'WDJBMJHT',
          verification_uri: `${ISSUER}/api/owner/device`,
          verification_uri_complete: `${ISSUER}/api/owner/device?user_code=WDJBMJHT`,
          expires_in: 1800,
          interval: 5,
        });
      }
      if (url.pathname === '/api/auth/device/token') {
        if (body?.device_code !== 'device-secret' || body.grant_type !== DEVICE_GRANT)
          return Response.json({ error: 'invalid_grant' }, { status: 400 });
        if (answer === 'allowed') {
          const response = Response.json({ access_token: 'abc', token_type: 'Bearer' });
          response.headers.append('set-cookie', `${COOKIE}; Path=/; HttpOnly; Secure`);
          response.headers.append('set-cookie', 'better-auth.dont_remember=; Max-Age=0');
          return response;
        }
        const error = { pending: 'authorization_pending', denied: 'access_denied', expired: 'expired_token' }[
          answer === 'slow_down' ? 'pending' : answer
        ];
        return Response.json({ error: answer === 'slow_down' ? 'slow_down' : error }, { status: 400 });
      }
      if (url.pathname === '/api/auth/bootstrap') {
        if (bootstrap) return bootstrap();
        if (headers.cookie !== COOKIE) return Response.json({ session: null });
        return Response.json({
          session: SESSION,
          ...(cloud === false ? { cloud: false } : {}),
        });
      }
      if (url.pathname === '/api/auth/pairing-proof') {
        return headers['x-po-csrf'] === '1' && headers.cookie === COOKIE
          ? Response.json({
              proof: 'a'.repeat(64),
              expiresAt: Date.now() + 60_000,
              cookie: COOKIE,
              subject: 'not-renderer-data',
            })
          : Response.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (url.pathname === '/api/auth/devices/enroll') return new Response('private failure', { status: 500 });
      if (url.pathname === '/api/auth/sign-out') return signOut?.(init.signal) ?? Response.json({ success: true });
      if (url.pathname.startsWith('/api/auth/organization/') || url.pathname === '/api/owner/organization')
        return headers['x-po-csrf'] === '1' && headers.cookie === COOKIE
          ? Response.json({ path: url.pathname + url.search })
          : Response.json({ message: 'Unauthorized' }, { status: 401 });
      return new Response('not found', { status: 404 });
    }
    if (url.origin === PROXY.url) {
      if (headers['x-po-cloud-key'] !== PROXY.cloudKey || headers.origin !== PROXY.url)
        return new Response('forbidden', { status: 403 });
      if (url.pathname === '/api/hosts' && init.method === 'POST') {
        if (proxyHost !== undefined) return new Response('exists', { status: 409 });
        proxyHost = body;
        return Response.json(body, { status: 201 });
      }
      if (url.pathname === '/api/hosts/cloud' && init.method === 'DELETE') {
        const removed = proxyHost !== undefined;
        proxyHost = undefined;
        proxyCredential = undefined;
        return Response.json({ removed }, { status: removed ? 200 : 404 });
      }
      if (url.pathname === '/api/hosts/cloud/credential' && init.method === 'PUT') {
        proxyCredential = body;
        return Response.json({ stored: true });
      }
    }
    return new Response('unexpected', { status: 500 });
  }) as typeof globalThis.fetch;
  return {
    fetch,
    calls,
    bootstrap: (next: typeof bootstrap) => {
      bootstrap = next;
    },
    signOut: (next: typeof signOut) => {
      signOut = next;
    },
    answer: (next: typeof answer) => {
      answer = next;
    },
    proxy: () => ({ host: proxyHost, credential: proxyCredential }),
    restartProxy: () => {
      proxyHost = undefined;
      proxyCredential = undefined;
    },
  };
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup(cloud?: boolean) {
  const store = memoryStore();
  const network = fakeNetwork(cloud);
  const opened: string[] = [];
  const onChanged = vi.fn();
  const account = (issuer = ISSUER) =>
    createCloudAccount({
      issuer: () => issuer,
      store,
      proxy: PROXY,
      openBrowser: async (url) => void opened.push(url),
      fetch: network.fetch,
      clientMetadata: () => 'desktop-device-only',
      onChanged,
      runEffect: defaultRunEffect,
    });
  return { store, network, account, opened, onChanged };
}

/** Starts Sign in with Po and lets the browser allow it after one pending poll. */
async function signIn(
  cloud: ReturnType<Awaited<ReturnType<typeof setup>>['account']>,
  network: ReturnType<typeof fakeNetwork>,
) {
  await cloud.signIn();
  const waiting = cloud.waitForSignIn();
  await vi.advanceTimersByTimeAsync(5_000);
  network.answer('allowed');
  await vi.advanceTimersByTimeAsync(5_000);
  return waiting;
}

describe('Po Cloud organization plugin library', () => {
  it('reads and verifies an exact pin only for the current account authority', async () => {
    const store = memoryStore();
    await store.save(
      JSON.stringify({
        recordId: 'record-1',
        subject: 'user',
        cookie: COOKIE,
        issuer: ISSUER,
        org: 'org-1',
        email: 'person@example.com',
      }),
    );
    const archive = new Uint8Array([1, 2, 3]);
    const pin = {
      org: 'org-1',
      name: '@home/sample',
      version: '1.0.0',
      sha256: createHash('sha256').update(archive).digest('hex'),
      integrity: await archiveIntegrity(archive),
      size: archive.byteLength,
    };
    const release = {
      ...pin,
      kind: 'agent',
      uploader: 'owner-1',
      removed: false,
      enabled: false,
      cloud: { status: 'desktop-only', reason: 'Not prepared' },
    };
    const route = '/hosts/cloud/api/plugins/library/releases';
    const releases = [
      release,
      { ...release, cloud: { status: 'agent-resources', reason: 'Resources only' } },
      { ...release, kind: 'runtime', cloud: { status: 'runtime-ready', reason: 'Admitted' } },
      { ...release, kind: 'runtime', cloud: { status: 'runtime-staging', reason: 'Enabled' } },
      { ...release, kind: 'runtime', cloud: { status: 'ready' } },
    ];
    let tampered = false;
    let remoteOrg = pin.org;
    const personal = route.replace('/releases', '/personal/releases');
    let personalOwner = 'user';
    let legacy = true;
    const request = vi.fn<typeof fetch>(async (value, init) => {
      const url = new URL(value instanceof Request ? value.url : value);
      expect(url.origin).toBe(ISSUER);
      expect(init?.headers).toMatchObject({ cookie: COOKIE, origin: 'po://', 'x-po-org': 'org-1' });
      expect(init?.redirect).toBe('error');
      if (url.pathname === personal) {
        if (legacy) return new Response(null, { status: 404 });
        const item = { ...release, personalOwner };
        if (init?.method === 'POST') {
          expect(init.body).toEqual(archive);
          expect(url.search).toBe('?kind=agent&format=tgz');
          return Response.json({ release: item });
        }
        return Response.json({ releases: [item] });
      }
      if (url.pathname === route)
        return Response.json({
          releases: releases.map((item) => ({ ...item, org: remoteOrg, privateField: 'not forwarded' })),
        });
      expect(url.pathname).toBe(`${legacy ? route : personal}/%40home%2Fsample/1.0.0/${pin.sha256}/archive`);
      return new Response(tampered ? new Uint8Array([3, 2, 1]) : archive);
    });
    const account = createCloudAccount({
      issuer: () => ISSUER,
      store,
      openBrowser: async () => {},
      fetch: request,
      runEffect: defaultRunEffect,
    });
    await expect(account.listOrgPlugins()).resolves.toEqual({ origin: ISSUER, org: 'org-1', releases });
    await expect(account.downloadOrgPlugin(ISSUER, pin)).resolves.toEqual(archive);
    await expect(account.downloadOrgPlugin('https://different.example', pin)).rejects.toThrow('Invalid organization');
    await expect(account.downloadOrgPlugin(ISSUER, { ...pin, org: 'org-2' })).rejects.toThrow('Invalid organization');
    expect(request).toHaveBeenCalledTimes(3);
    legacy = false;
    const item = { ...release, personalOwner };
    expect((await account.listOrgPlugins()).releases).toEqual([...releases, item]);
    await expect(account.uploadPersonalPlugin(archive, 'agent', 'tgz')).resolves.toEqual(item);
    await expect(account.downloadOrgPlugin(ISSUER, { ...pin, personalOwner })).resolves.toEqual(archive);
    personalOwner = 'foreign';
    await expect(account.downloadOrgPlugin(ISSUER, { ...pin, personalOwner })).rejects.toThrow('Invalid organization');
    await expect(account.listOrgPlugins()).rejects.toThrow('invalid organization');
    await expect(account.uploadPersonalPlugin(archive, 'agent', 'tgz')).rejects.toThrow('invalid organization');
    legacy = true;
    tampered = true;
    await expect(account.downloadOrgPlugin(ISSUER, pin)).rejects.toThrow('integrity mismatch');
    remoteOrg = 'org-2';
    await expect(account.listOrgPlugins()).rejects.toThrow('invalid organization plugin library');
    await store.clear();
    await expect(account.listOrgPlugins()).rejects.toThrow('Sign in');
  });
});

describe('Po Cloud account', () => {
  it.each([false, undefined])(
    'supports a process-only account with no cloud proxy (cloud: %s)',
    async (cloudCapability) => {
      const network = fakeNetwork(cloudCapability);
      const store = memoryStore();
      const account = createCloudAccount({
        issuer: () => ISSUER,
        store,
        fetch: network.fetch,
        openBrowser: vi.fn(async () => undefined),
        runEffect: defaultRunEffect,
      });
      await expect(signIn(account, network)).resolves.toMatchObject({ signedIn: true, issuer: ISSUER, org: 'org-1' });
      await expect(account.restore()).resolves.toMatchObject({ signedIn: true });
      const proof = await account.pairingProof({ requestId: 'pending', hostPublicKey: 'h'.repeat(91) });
      expect(proof.proof).toBe('a'.repeat(64));
      expect(JSON.stringify(proof)).not.toContain(COOKIE);
      expect(network.calls.every((call) => new URL(call.url).origin === ISSUER)).toBe(true);
      await expect(account.signOut()).resolves.toEqual(SIGNED_OUT);
      expect(store.value).toBeUndefined();
    },
  );

  it.each(['save', 'attach', 'cancel'] as const)(
    'keeps an existing account and proxy when a replacement fails during %s',
    async (stage) => {
      const network = fakeNetwork();
      const store = memoryStore();
      const nextCookie = '__Secure-better-auth.session_token=next.sig';
      let replacing = false;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const cloud = createCloudAccount({
        issuer: () => ISSUER,
        proxy: PROXY,
        openBrowser: async () => undefined,
        runEffect: defaultRunEffect,
        store: {
          load: () => store.load(),
          clear: () => store.clear(),
          save: async (value) => {
            if (JSON.parse(value).cookie === nextCookie) {
              if (stage === 'save') throw new Error('write denied');
              if (stage === 'cancel') await held;
            }
            await store.save(value);
          },
        },
        fetch: (async (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input);
          if (replacing && url.pathname.endsWith('/device/token'))
            return Response.json(
              { access_token: 'next' },
              { headers: { 'set-cookie': `${nextCookie}; Path=/; HttpOnly; Secure` } },
            );
          if (
            replacing &&
            url.pathname.endsWith('/bootstrap') &&
            new Headers(init?.headers).get('cookie') === nextCookie
          )
            return Response.json({
              session: {
                userId: 'next',
                email: 'next@example.com',
                org: 'next-team',
                orgs: [{ org: 'next-team', name: 'Next' }],
              },
            });
          if (
            stage === 'attach' &&
            url.origin === PROXY.url &&
            init?.method === 'PUT' &&
            typeof init.body === 'string' &&
            JSON.parse(init.body).cookie === nextCookie
          )
            return Response.json({ error: 'proxy unavailable' }, { status: 503 });
          return network.fetch(input, init);
        }) as typeof fetch,
      });
      await signIn(cloud, network);
      const previous = store.value;
      replacing = true;
      await cloud.signIn();
      const failed = expect(cloud.waitForSignIn()).rejects.toThrow(
        stage === 'save' ? 'write denied' : stage === 'attach' ? 'proxy unavailable' : 'cancelled',
      );
      await vi.advanceTimersByTimeAsync(5_000);
      if (stage === 'cancel') {
        await cloud.cancelSignIn();
        release();
      }
      await failed;
      expect(store.value).toBe(previous);
      expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
      await expect(cloud.status()).resolves.toMatchObject({
        signedIn: true,
        email: 'person@example.com',
        org: 'org-1',
      });
      expect(network.calls.filter((call) => call.url.endsWith('/sign-out')).map((call) => call.headers.cookie)).toEqual(
        [nextCookie],
      );
    },
  );

  it('decorates identity and loopback API calls with redirect refusal', async () => {
    const { network, account } = await setup();
    await signIn(account(), network);
    expect(network.calls.some((call) => new URL(call.url).origin === ISSUER)).toBe(true);
    expect(network.calls.some((call) => new URL(call.url).origin === PROXY.url)).toBe(true);
    for (const call of network.calls) {
      expect(call.headers['x-po-client-metadata']).toBe('desktop-device-only');
      expect(call.redirect).toBe('error');
    }
  });

  it('signs in with Po in the browser, reads the org, and hands the credential to the proxy', async () => {
    const { store, network, account, opened } = await setup();
    const cloud = account();
    await expect(cloud.signIn()).resolves.toEqual({
      code: 'WDJB-MJHT',
      url: `${ISSUER}/api/owner/device?user_code=WDJBMJHT`,
      expiresAt: expect.any(Number),
    });
    expect(opened).toEqual([`${ISSUER}/api/owner/device?user_code=WDJBMJHT`]);
    await cloud.openSignIn();
    expect(opened).toHaveLength(2);
    const waiting = cloud.waitForSignIn();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(network.calls.filter((call) => call.url.endsWith('/device/token'))).toHaveLength(1);
    network.answer('allowed');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(waiting).resolves.toEqual({
      signedIn: true,
      verification: 'live',
      subject: 'user',
      verified: true,
      offline: false,
      email: 'person@example.com',
      org: 'org-1',
      team: 'Home',
      issuer: ISSUER,
    });
    expect(
      network.calls
        .filter((call) => new URL(call.url).origin === ISSUER)
        .every((call) => call.headers.origin === 'po://'),
    ).toBe(true);
    expect(network.proxy()).toEqual({
      host: { hostKey: 'cloud', origin: ISSUER, label: 'Po Cloud' },
      credential: { cookie: COOKIE, org: 'org-1' },
    });
    expect(JSON.parse(store.value ?? '')).toEqual({
      subject: 'user',
      recordId: (await waiting).target.recordId,
      cookie: COOKIE,
      org: 'org-1',
      issuer: ISSUER,
      email: 'person@example.com',
      team: 'Home',
    });
  });

  it('signs in to an account-only Node issuer without connecting a phantom cloud host, including after restore', async () => {
    const { store, network, account } = await setup(false);
    const signedIn = await signIn(account(), network);
    expect(signedIn).toMatchObject({ signedIn: true, issuer: ISSUER, org: 'org-1', cloud: false });
    expect(JSON.parse(store.value ?? '')).toMatchObject({ cookie: COOKIE, cloud: false });
    expect(network.proxy()).toEqual({ host: undefined, credential: undefined });
    network.restartProxy();
    await expect(account().restore()).resolves.toEqual({ ...signedIn });
    expect(network.proxy()).toEqual({ host: undefined, credential: undefined });
    expect(network.calls.some((call) => call.method === 'POST' && call.url === `${PROXY.url}/api/hosts`)).toBe(false);
    // Account-only sign-in still supports its Team page through the main-process cookie.
    await account().team({ method: 'GET', path: '/api/auth/organization/get-full-organization' });
    expect(network.calls.at(-1)?.headers.cookie).toBe(COOKIE);
  });

  it('waits longer after slow_down, and reports a denied or expired sign-in', async () => {
    const { network, account } = await setup();
    const cloud = account();
    await cloud.signIn();
    network.answer('slow_down');
    const denied = cloud.waitForSignIn();
    const settled = expect(denied).rejects.toThrow('denied');
    await vi.advanceTimersByTimeAsync(5_000);
    network.answer('denied');
    // The next poll waits 10 s, not 5 s.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(network.calls.filter((call) => call.url.endsWith('/device/token'))).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5_000);
    await settled;
    await expect(cloud.waitForSignIn()).rejects.toThrow('Start signing in first');

    await cloud.signIn();
    network.answer('expired');
    const expired = expect(cloud.waitForSignIn()).rejects.toThrow('expired');
    await vi.advanceTimersByTimeAsync(5_000);
    await expired;
    expect(network.proxy().host).toBeUndefined();
  });

  it('stops polling when cancelled', async () => {
    const { network, account } = await setup();
    const cloud = account();
    await cloud.signIn();
    const cancelled = expect(cloud.waitForSignIn()).rejects.toThrow('cancelled');
    await cloud.cancelSignIn();
    await cancelled;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(network.calls.filter((call) => call.url.endsWith('/device/token'))).toHaveLength(0);
  });

  it('does not reopen a sign-in returned after cancellation', async () => {
    const opened = vi.fn(async () => undefined);
    let respond!: (response: Response) => void;
    const account = createCloudAccount({
      issuer: () => ISSUER,
      store: memoryStore(),
      openBrowser: opened,
      runEffect: defaultRunEffect,
      fetch: (() =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        })) as typeof fetch,
    });
    const started = account.signIn();
    const cancelled = expect(started).rejects.toThrow('cancelled');
    await account.cancelSignIn();
    respond(Response.json({ device_code: 'd', user_code: 'WDJBMJHT', verification_uri_complete: `${ISSUER}/signin` }));
    await cancelled;
    expect(opened).not.toHaveBeenCalled();
    await expect(account.waitForSignIn()).rejects.toThrow('Start signing in first');
  });

  it.each(
    ['device/token', 'bootstrap'].flatMap((route) => ['cancel', 'sign-out'].map((action) => ({ route, action }))),
  )('revokes and does not save a late $route after $action', async ({ route, action }) => {
    const network = fakeNetwork(false);
    const store = memoryStore();
    let respond!: () => void;
    const request = vi.fn(async (url: URL | RequestInfo, init?: RequestInit) => {
      const response = await network.fetch(url, init);
      if ((url instanceof Request ? url.url : url.toString()).endsWith(`/${route}`))
        await new Promise<void>((resolve) => {
          respond = resolve;
        });
      return response;
    });
    const account = createCloudAccount({
      issuer: () => ISSUER,
      store,
      openBrowser: async () => {},
      fetch: request as typeof fetch,
      runEffect: defaultRunEffect,
    });
    await account.signIn();
    network.answer('allowed');
    const waiting = account.waitForSignIn();
    const cancelled = expect(waiting).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(respond).toBeTypeOf('function');
    if (action === 'cancel') await account.cancelSignIn();
    else await account.signOut();
    respond();
    await cancelled;
    expect(store.value).toBeUndefined();
    expect(network.calls.find((call) => call.url === `${ISSUER}/api/auth/sign-out`)?.headers.cookie).toBe(COOKIE);
    await expect(account.status()).resolves.toEqual({ ...SIGNED_OUT, issuer: ISSUER });
  });

  it('revokes a returned credential when bootstrap rejects', async () => {
    const network = fakeNetwork(false);
    const store = memoryStore();
    const account = createCloudAccount({
      issuer: () => ISSUER,
      store,
      openBrowser: async () => {},
      runEffect: defaultRunEffect,
      fetch: (async (url, init) => {
        if ((url instanceof Request ? url.url : url.toString()).endsWith('/bootstrap'))
          throw new Error('bootstrap failed');
        return network.fetch(url, init);
      }) as typeof fetch,
    });
    await account.signIn();
    network.answer('allowed');
    const rejected = expect(account.waitForSignIn()).rejects.toThrow('bootstrap failed');
    await vi.advanceTimersByTimeAsync(5_000);
    await rejected;
    expect(store.value).toBeUndefined();
    expect(network.calls.find((call) => call.url === `${ISSUER}/api/auth/sign-out`)?.headers.cookie).toBe(COOKIE);
    await expect(account.waitForSignIn()).rejects.toThrow('Start signing in first');
  });

  it.each(['save', 'attach'])('cleans up cancellation during %s before a replacement commits', async (stage) => {
    const network = fakeNetwork();
    const store = memoryStore();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let blocked = false;
    const account = createCloudAccount({
      issuer: () => ISSUER,
      runEffect: defaultRunEffect,
      store: {
        ...store,
        load: () => store.load(),
        clear: () => store.clear(),
        save: async (value) => {
          if (stage === 'save' && !blocked) {
            blocked = true;
            await held;
          }
          await store.save(value);
        },
      },
      proxy: PROXY,
      openBrowser: async () => {},
      fetch: (async (url, init) => {
        const response = await network.fetch(url, init);
        if (
          stage === 'attach' &&
          (url instanceof Request ? url.url : url.toString()).endsWith('/credential') &&
          !blocked
        ) {
          blocked = true;
          await held;
        }
        return response;
      }) as typeof fetch,
    });
    await account.signIn();
    network.answer('allowed');
    const cancelled = expect(account.waitForSignIn()).rejects.toThrow('cancelled');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(blocked).toBe(true);
    const signedOut = account.signOut();
    await account.signIn();
    const replacement = account.waitForSignIn();
    await vi.advanceTimersByTimeAsync(5_000);
    release();
    await cancelled;
    await signedOut;
    await expect(replacement).resolves.toMatchObject({ signedIn: true, issuer: ISSUER });
    expect(JSON.parse(store.value ?? '').cookie).toBe(COOKIE);
    expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
    expect(
      network.calls.some((call) => call.url === `${ISSUER}/api/auth/sign-out` && call.headers.cookie === COOKIE),
    ).toBe(true);
  });

  it('refuses a sign-in page on another origin', async () => {
    const { opened } = await setup();
    const cloud = createCloudAccount({
      issuer: () => ISSUER,
      store: { load: async () => undefined, save: async () => undefined, clear: async () => undefined },
      proxy: PROXY,
      openBrowser: async (url) => void opened.push(url),
      runEffect: defaultRunEffect,
      fetch: (async () =>
        Response.json({
          device_code: 'd',
          user_code: 'WDJBMJHT',
          verification_uri_complete: 'https://evil.example/device',
        })) as typeof fetch,
    });
    await expect(cloud.signIn()).rejects.toThrow('invalid sign-in');
    expect(opened).toEqual([]);
  });

  it('restores the stored account into a fresh proxy after a restart', async () => {
    const { network, account } = await setup();
    await signIn(account(), network);
    network.restartProxy();
    const restarted = account();
    await expect(restarted.status()).resolves.toMatchObject({ signedIn: true, org: 'org-1' });
    await expect(restarted.restore()).resolves.toMatchObject({ signedIn: true, email: 'person@example.com' });
    expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
  });

  it('verifies memberships before the presentation proxy starts and binds only after health', async () => {
    const { network, account, store } = await setup();
    await signIn(account(), network);
    network.restartProxy();
    let ready = false;
    const restarted = createCloudAccount({
      issuer: () => ISSUER,
      store,
      proxy: { ...PROXY, ready: () => ready },
      openBrowser: async () => {},
      fetch: network.fetch,
      runEffect: defaultRunEffect,
    });
    await expect(restarted.status()).resolves.toMatchObject({ signedIn: true, org: 'org-1' });
    expect(network.proxy().credential).toBeUndefined();
    ready = true;
    await restarted.restore();
    expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
  });

  it('drops an account that belongs to another issuer', async () => {
    const { store, network, account } = await setup();
    await signIn(account(), network);
    network.restartProxy();
    await expect(account('https://other.example').restore()).resolves.toEqual(SIGNED_OUT);
    expect(store.value).toBeUndefined();
    expect(network.proxy().host).toBeUndefined();
  });

  it('signs out of the identity home, the store, and the proxy', async () => {
    const { store, network, account } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    await expect(cloud.signOut()).resolves.toEqual(SIGNED_OUT);
    const signOut = network.calls.find((call) => call.url === `${ISSUER}/api/auth/sign-out`);
    expect(signOut?.headers.cookie).toBe(COOKIE);
    expect(network.proxy()).toEqual({ host: undefined, credential: undefined });
    expect(store.value).toBeUndefined();
    await expect(account().status()).resolves.toEqual({ ...SIGNED_OUT, issuer: ISSUER });
  });

  it('returns only a destination-bound proof and sends the account cookie only to its configured issuer', async () => {
    const { network, account } = await setup(false);
    const cloud = account();
    const destination = { requestId: 'pending-1', hostPublicKey: 'A'.repeat(100) };
    await expect(cloud.pairingProof(destination)).rejects.toThrow('Sign in before pairing.');
    await signIn(cloud, network);
    const result = await cloud.pairingProof(destination);
    expect(result).toEqual({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 });
    expect(JSON.stringify(result)).not.toContain(COOKIE);
    const sent = network.calls.at(-1)!;
    expect(sent.url).toBe(`${ISSUER}/api/auth/pairing-proof`);
    expect(sent.body).toEqual(destination);
    expect(sent.redirect).toBe('error');
    expect(sent.headers).toMatchObject({ cookie: COOKIE, origin: 'po://', 'x-po-csrf': '1' });
    expect(network.proxy().credential).toBeUndefined();
    const calls = network.calls.length;
    for (const invalid of [
      null,
      [],
      {},
      { ...destination, requestId: '' },
      { ...destination, hostPublicKey: 'bad' },
      { ...destination, issuer: 'https://other.example' },
    ]) {
      await expect(cloud.pairingProof(invalid)).rejects.toThrow('Invalid pairing request.');
    }
    expect(network.calls).toHaveLength(calls);
    await expect(account('https://other.example').pairingProof(destination)).rejects.toThrow('Sign in before pairing.');
    expect(network.calls).toHaveLength(calls);
  });

  it('refuses malformed issuer proof responses and a proof completed after sign-out', async () => {
    const store = memoryStore();
    const record = {
      recordId: 'record-1',
      subject: 'user',
      cookie: COOKIE,
      issuer: ISSUER,
      org: 'org-1',
      email: 'person@example.com',
      cloud: false,
    };
    const destination = { requestId: 'pending-1', hostPublicKey: 'A'.repeat(100) };
    const request = vi.fn(async () => Response.json({ proof: 'bad', expiresAt: 1 }));
    const cloud = createCloudAccount({
      issuer: () => ISSUER,
      proxy: PROXY,
      store,
      openBrowser: async () => {},
      fetch: request as typeof fetch,
      runEffect: defaultRunEffect,
    });
    store.value = JSON.stringify(record);
    await expect(cloud.pairingProof(destination)).rejects.toThrow('Po returned an invalid pairing proof.');
    let finish!: (response: Response) => void;
    request.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
    );
    const pending = cloud.pairingProof(destination);
    const refused = expect(pending).rejects.toThrow('Account changed while pairing. Try again.');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    store.value = undefined;
    finish(Response.json({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 }));
    await refused;
  });

  it('distinguishes an unavailable enrollment service from a refused account', async () => {
    const { network, account } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    const path = '/api/auth/devices/enroll';
    await expect(cloud.enrollmentRequest!(ISSUER, 'other', path, {})).rejects.toThrow('Verify this account first.');
    await expect(cloud.enrollmentRequest!(ISSUER, 'user', path, {})).rejects.toMatchObject({
      _tag: 'CloudEnrollmentUnavailable',
      status: 500,
    });
  });
  it("sends the renderer's Team calls with the stored session, and only Team calls", async () => {
    const { network, account } = await setup();
    const cloud = account();
    await expect(cloud.team({ method: 'GET', path: '/api/auth/organization/get-full-organization' })).rejects.toThrow(
      'Sign in to Po Cloud first.',
    );
    await signIn(cloud, network);
    await expect(cloud.team({ method: 'GET', path: '/api/auth/organization/get-full-organization' })).resolves.toEqual({
      path: '/api/auth/organization/get-full-organization',
    });
    const sent = network.calls.at(-1)!;
    expect(sent.headers).toMatchObject({ cookie: COOKIE, origin: 'po://', 'x-po-csrf': '1' });
    for (const refused of [
      { method: 'POST', path: '/api/auth/organization/set-active', body: { organizationId: 'x' } },
      { method: 'POST', path: '/api/auth/sign-out' },
      { method: 'DELETE', path: '/api/owner/organization' },
      { method: 'POST', path: '/api/auth/organization/leave', body: 'org-1' },
      'not a call',
    ])
      await expect(cloud.team(refused)).rejects.toThrow('Po Cloud refused this Team request.');
    await expect(cloud.status()).resolves.toMatchObject({ signedIn: true });
  });

  it('names the renamed team on the account line', async () => {
    const { network, account } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    await cloud.team({
      method: 'POST',
      path: '/api/auth/organization/update',
      body: { organizationId: 'org-1', data: { name: 'Renamed' } },
    });
    await expect(cloud.status()).resolves.toMatchObject({ signedIn: true, team: 'Renamed' });
  });
  it('signs Desktop out after it leaves or deletes its team', async () => {
    const { store, network, account } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    await cloud.team({ method: 'POST', path: '/api/auth/organization/leave', body: { organizationId: 'org-1' } });
    expect(store.value).toBeUndefined();
    expect(network.proxy().host).toBeUndefined();
    await signIn(cloud, network);
    await cloud.team({ method: 'POST', path: '/api/auth/organization/delete', body: { organizationId: 'org-1' } });
    await expect(cloud.status()).resolves.toEqual({ ...SIGNED_OUT, issuer: ISSUER });
  });
});

describe('Po Cloud stored account', () => {
  it('reports the configured issuer while signed out without networking or exposing a credential', async () => {
    const { account, network } = await setup();
    await expect(account().status()).resolves.toEqual({ ...SIGNED_OUT, issuer: ISSUER });
    expect(network.calls).toEqual([]);
  });

  it('keeps unconfigured packaged status readable while refusing sign-in', async () => {
    const account = createCloudAccount({
      issuer: () => resolveCloudIssuer(undefined, true),
      store: memoryStore(),
      openBrowser: async () => {},
      runEffect: defaultRunEffect,
    });
    await expect(account.status()).resolves.toEqual(SIGNED_OUT);
    await expect(account.signIn()).rejects.toThrow('PO_DESKTOP_CLOUD_ISSUER');
  });

  it('reads an unreadable or incomplete stored value as signed out', async () => {
    const { store, account } = await setup();
    for (const value of ['not json', '{"cookie":"c","org":"o"}']) {
      store.value = value;
      await expect(account().status()).resolves.toEqual({ ...SIGNED_OUT, issuer: ISSUER });
    }
  });
});

describe('Po Cloud account revalidation', () => {
  it('switches a live account only after fresh membership and destination verification', async () => {
    const { account, network } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    const orgs = [...SESSION.orgs, { org: 'other', name: 'New' }];
    network.bootstrap(() =>
      Response.json({
        session: {
          ...SESSION,
          orgs,
          ...(network.calls.some((c) => c.url.endsWith('/organization/set-active')) && {
            org: 'other',
            orgName: 'New',
          }),
        },
      }),
    );
    expect((await cloud.status()).orgs).toEqual(orgs);
    await expect(cloud.switchTeam!('invalid')).rejects.toThrow();
    const switchTo = cloud.switchTeam!('other');
    await expect(cloud.switchTeam!('other')).rejects.toThrow('already in progress');
    const result = await switchTo;
    expect(result).toMatchObject({ verification: 'live', org: 'other', subject: SESSION.userId });
    expect(result).not.toHaveProperty('target');
    expect(JSON.stringify(result)).not.toContain(COOKIE);
    expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'other' });
  });

  it.each(['identity_changed', 'access_revoked'] as const)(
    'recovers %s only with authorized teams and a fresh bootstrap',
    async (reason) => {
      const { store, account, network } = await setup();
      const cloud = account();
      await signIn(cloud, network);
      const session = {
        ...SESSION,
        userId: reason === 'identity_changed' ? 'other' : 'user',
        org: 'other',
        orgName: 'New',
        orgs: [{ org: 'other', name: 'New', secret: COOKIE }],
      };
      network.bootstrap(() => Response.json({ session }));
      const status = await cloud.status();
      expect(status.verification).toBe(reason);
      expect(status).not.toHaveProperty('subject');
      expect(status.recovery?.orgs).toEqual([{ org: 'other', name: 'New' }]);
      expect(JSON.stringify(status)).not.toContain(COOKIE);
      expect(store.value).toBeUndefined();
      expect(network.proxy().credential).toBeUndefined();
      await expect(cloud.switchTeam!('invalid')).rejects.toThrow();
      const result =
        reason === 'identity_changed' ? await cloud.acceptIdentityChange!() : await cloud.switchTeam!('other');
      expect(result.verification).toBe('live');
      expect(result.subject).toBe(session.userId);
      expect(JSON.stringify(result)).not.toContain(COOKIE);
      expect(JSON.parse(store.value ?? '').subject).toBe(session.userId);
      expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'other' });
      expect(network.calls.find((c) => c.url.endsWith('/organization/set-active'))?.body).toEqual({
        organizationId: 'other',
      });
    },
  );

  it('rejects records missing recordId or subject', async () => {
    const { store, account, network } = await setup();
    const base = { cookie: COOKIE, issuer: ISSUER, org: 'org-1', email: 'person@example.com' };
    for (const invalid of [
      base,
      { ...base, subject: 'user' },
      { ...base, recordId: 'record-1' },
      { ...base, recordId: 'record-1', subject: '  ' },
    ]) {
      store.value = JSON.stringify(invalid);
      expect((await account().restore()).verification).toBe('signed_out');
    }
    expect(network.calls).toHaveLength(0);
  });

  it('uses the 403 recheck roster and signs out when it is empty', async () => {
    const { account, network } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    network.bootstrap(
      vi
        .fn()
        .mockReturnValueOnce(new Response(null, { status: 403 }))
        .mockReturnValueOnce(Response.json({ session: { ...SESSION, org: null, orgs: [], needsOrg: 'create' } })),
    );
    expect(await cloud.status()).toMatchObject({ verification: 'access_revoked', recovery: { orgs: [] } });
    expect((await cloud.switchTeam!('invalid')).verification).toBe('signed_out');
    expect(network.calls.some((c) => c.url.endsWith('/organization/set-active'))).toBe(false);
  });

  it('rechecks forbidden bootstrap for expiration', async () => {
    const { account, network } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    const read = vi
      .fn()
      .mockReturnValueOnce(new Response(null, { status: 403 }))
      .mockReturnValueOnce(Response.json({ session: null }));
    network.bootstrap(read);
    expect((await cloud.status()).verification).toBe('session_expired');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([
    [200, { session: null }],

    [401, {}],
    [403, {}],
  ] as const)('clears and detaches on authoritative bootstrap %s %j', async (code, body) => {
    const { store, account, network, onChanged } = await setup();
    const cloud = account();
    const { target } = await signIn(cloud, network);
    const clear = vi.spyOn(store, 'clearIfMatches');
    network.bootstrap(() => Response.json(body, { status: code }));
    await expect(cloud.status()).resolves.toEqual({
      ...SIGNED_OUT,
      verification: code === 403 ? 'access_revoked' : 'session_expired',
      issuer: ISSUER,
    });
    expect(clear).toHaveBeenCalledExactlyOnceWith(target.recordId);
    expect(store.value).toBeUndefined();
    expect(network.proxy().credential).toBeUndefined();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it.each([429, 503, 'timeout', 'network', 'TimeoutError'] as const)(
    'retains the session offline after %s and coalesces a hung bootstrap',
    async (failure) => {
      const { store, account, network, onChanged } = await setup();
      const cloud = account();
      await signIn(cloud, network);
      const previous = store.value;
      const bootstrap = vi.fn(() => {
        if (failure === 'timeout') return new Promise<Response>(() => {});
        if (failure === 'network') throw new TypeError('fetch failed');
        if (failure === 'TimeoutError') throw new DOMException('timeout', 'TimeoutError');
        return Response.json({}, { status: failure });
      });
      network.bootstrap(bootstrap);
      const first = cloud.status();
      const second = cloud.restore();
      await vi.advanceTimersByTimeAsync(5_000);
      const offline = {
        signedIn: true,
        verified: false,
        verification: typeof failure === 'number' ? 'service_unavailable' : 'offline',
        offline: typeof failure !== 'number',
        org: 'org-1',
      };
      await expect(first).resolves.toMatchObject(offline);
      await expect(second).resolves.toMatchObject(offline);
      if (failure === 'timeout') expect(bootstrap).toHaveBeenCalledTimes(1);
      expect(store.value).toBe(previous);
      expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
      expect(onChanged).not.toHaveBeenCalled();
      network.bootstrap(undefined);
      await expect(cloud.status()).resolves.toMatchObject({ signedIn: true, verified: true, offline: false });
    },
  );

  it('does not clear a replacement login on late unauthorized bootstrap', async () => {
    const { store, account, network } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    const next = account();
    await next.signIn();
    const waiting = next.waitForSignIn();
    await vi.advanceTimersByTimeAsync(4_999);
    let respond!: (response: Response) => void;
    let started!: () => void;
    const bootstrap = new Promise<Response>((resolve) => {
      respond = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    network.bootstrap(() => {
      started();
      return bootstrap;
    });
    const validating = cloud.status();
    await ready;
    network.bootstrap(undefined);
    await vi.advanceTimersByTimeAsync(1);
    const replacement = await waiting;
    respond(Response.json({ session: null }));
    await expect(validating).resolves.toMatchObject({ signedIn: true, verified: true, offline: false });
    expect(JSON.parse(store.value ?? '').recordId).toBe(replacement.target.recordId);
  });

  it('discards a targeted attempt without loading or clobbering a replacement on the shared store', async () => {
    const { store, account, network, onChanged } = await setup();
    const first = account();
    const old = await signIn(first, network);
    expect(structuredClone(old)).not.toHaveProperty('target');
    const second = account();
    const replacement = await signIn(second, network);
    expect(old.target.recordId).not.toBe(replacement.target.recordId);
    const load = vi.spyOn(store, 'load');
    const clear = vi.spyOn(store, 'clearIfMatches');
    await first.signOut(old.target);
    expect(load).not.toHaveBeenCalled();
    expect(clear).toHaveBeenCalledExactlyOnceWith(old.target.recordId);
    expect(onChanged).not.toHaveBeenCalled();
    expect(JSON.parse(store.value ?? '').recordId).toBe(replacement.target.recordId);
    expect(network.proxy().credential).toEqual({ cookie: COOKIE, org: 'org-1' });
    await second.signOut(replacement.target);
    expect(load).not.toHaveBeenCalled();
    expect(store.value).toBeUndefined();
    expect(network.proxy().credential).toBeUndefined();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('clears, detaches and emits before dispatching a bounded revoke to a hung issuer', async () => {
    const { store, account, network, onChanged } = await setup();
    const cloud = account();
    await signIn(cloud, network);
    let respond!: (response: Response) => void;
    const revoke = vi.fn((signal: AbortSignal | null | undefined) => {
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(store.value).toBeUndefined();
      expect(network.proxy().credential).toBeUndefined();
      expect(onChanged).toHaveBeenCalledTimes(1);
      return new Promise<Response>((resolve) => {
        respond = resolve;
      });
    });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    network.signOut(revoke);
    await expect(cloud.signOut()).resolves.toEqual(SIGNED_OUT);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(timeout).toHaveBeenCalledWith(5_000);
    timeout.mockRestore();
    const replacement = await signIn(cloud, network);
    respond(Response.json({ success: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(store.value ?? '').recordId).toBe(replacement.target.recordId);
  });
});

describe('Po Cloud issuer', () => {
  it('defaults only in development builds and requires an HTTPS origin', () => {
    expect(resolveCloudIssuer(undefined, false)).toBe(DEFAULT_CLOUD_ISSUER);
    expect(() => resolveCloudIssuer(undefined, true)).toThrow('PO_DESKTOP_CLOUD_ISSUER');
    expect(() => resolveCloudIssuer(' ', true)).toThrow('PO_DESKTOP_CLOUD_ISSUER');
    expect(resolveCloudIssuer('https://cloud.example/', true)).toBe('https://cloud.example');
    expect(resolveCloudIssuer('http://localhost:8787', false)).toBe('http://localhost:8787');
    expect(() => resolveCloudIssuer('http://cloud.example', true)).toThrow('HTTPS origin');
    expect(() => resolveCloudIssuer('https://cloud.example/path', true)).toThrow('HTTPS origin');
  });
});

it('rejects a late switch bootstrap after sign-out without reinstalling credentials', async () => {
  const { store, account, network } = await setup();
  const cloud = account();
  await signIn(cloud, network);
  const orgs = [...SESSION.orgs, { org: 'other', name: 'New' }];
  let finish!: (response: Response) => void;
  const delayed = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  network.bootstrap(() =>
    network.calls.some((c) => c.url.endsWith('/organization/set-active'))
      ? delayed
      : Response.json({ session: { ...SESSION, orgs } }),
  );
  const pending = cloud.switchTeam!('other');
  await vi.advanceTimersByTimeAsync(0);
  expect(network.calls.some((c) => c.url.endsWith('/organization/set-active'))).toBe(true);
  await cloud.signOut();
  finish(Response.json({ session: { ...SESSION, orgs, org: 'other' } }));
  await expect(pending).rejects.toThrow();
  expect(store.value).toBeUndefined();
  expect(network.proxy().credential).toBeUndefined();
});

describe('injected runEffect boundary', () => {
  it('uses runEffect with fake timers for sign-in polling and cancellation', async () => {
    const { store, network } = await setup();
    let calls = 0;
    const runEffect: CloudAccountRunEffect = (effect, options) => {
      calls += 1;
      return Effect.runPromise(effect, options);
    };
    const cloud = createCloudAccount({
      issuer: () => ISSUER,
      store,
      proxy: PROXY,
      openBrowser: async () => {},
      fetch: network.fetch,
      runEffect,
    });
    const started = await cloud.signIn();
    const waiting = cloud.waitForSignIn(started.code);
    await vi.advanceTimersByTimeAsync(1_000);
    await cloud.cancelSignIn(started.code);
    await expect(waiting).rejects.toThrow('Sign-in was cancelled.');
    expect(calls).toBe(1);
    const next = await cloud.signIn();
    const nextWait = cloud.waitForSignIn(next.code);
    await vi.advanceTimersByTimeAsync(5_000);
    network.answer('allowed');
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(nextWait).resolves.toMatchObject({ signedIn: true, verified: true, offline: false });
    expect(calls).toBeGreaterThanOrEqual(3);
  });

  it('aborts hung bootstrap and returns offline under fake timers via runEffect', async () => {
    const { store, network } = await setup();
    let calls = 0;
    const runEffect: CloudAccountRunEffect = (effect, options) => {
      calls += 1;
      return Effect.runPromise(effect, options);
    };
    let aborted = false;
    const fetchWithAbortSpy: typeof fetch = (input, init) => {
      const url = typeof input === 'string' ? input : 'url' in input ? input.url : input.href;
      if (url.endsWith('/api/auth/bootstrap')) {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
        });
      }
      return network.fetch(input, init);
    };
    const cloud = createCloudAccount({
      issuer: () => ISSUER,
      store,
      proxy: PROXY,
      openBrowser: async () => {},
      fetch: fetchWithAbortSpy,
      runEffect,
    });
    await signIn(cloud, network);
    const previous = store.value;
    network.bootstrap(() => new Promise<Response>(() => {}));
    const status = cloud.status();
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(status).resolves.toMatchObject({
      signedIn: true,
      verified: false,
      offline: true,
      verification: 'offline',
    });
    expect(aborted).toBe(true);
    expect(store.value).toBe(previous);
    network.bootstrap(() => {
      throw new TypeError('fetch failed');
    });
    await expect(cloud.status()).resolves.toMatchObject({
      signedIn: true,
      verified: false,
      offline: true,
      verification: 'offline',
    });
    network.bootstrap(undefined);
    await expect(cloud.status()).resolves.toMatchObject({ signedIn: true, verified: true, offline: false });
    expect(calls).toBeGreaterThanOrEqual(5);
  });
});
