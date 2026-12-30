import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  DEFAULT_HOST_INVENTORY_CONCURRENCY,
  createBrowserAccount,
  fetchHostInventories,
} from '../../src/services/browserAccount';

const ISSUER = 'https://node.example';
const COOKIE = '__Secure-better-auth.session_token=server-only';

function fixture() {
  const calls: { path: string; cookie: string | null }[] = [];
  let allow = false;
  let holdBootstrap = false;
  let release: (() => void) | undefined;
  const request = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    expect(url.origin).toBe(ISSUER);
    const headers = new Headers(init?.headers);
    expect(headers.get('origin')).toBe('po://');
    calls.push({ path: url.pathname, cookie: headers.get('cookie') });
    if (url.pathname === '/api/auth/device/code')
      return Response.json({
        device_code: 'private-device-code',
        user_code: 'ABCD1234',
        interval: 1,
        expires_in: 60,
        verification_uri_complete: `${ISSUER}/api/auth/browser/device?user_code=ABCD1234`,
      });
    if (url.pathname === '/api/auth/device/token')
      return allow
        ? Response.json(
            { access_token: 'opaque' },
            { headers: { 'set-cookie': `${COOKIE}; Path=/; Secure; HttpOnly` } },
          )
        : Response.json({ error: 'authorization_pending' }, { status: 400 });
    if (url.pathname === '/api/auth/bootstrap') {
      expect(headers.get('cookie')).toBe(COOKIE);
      if (holdBootstrap)
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      return Response.json({
        cloud: false,
        session: {
          userId: 'member',
          email: 'member@example.com',
          org: 'team',
          orgName: 'Lab',
          orgs: [{ org: 'team', name: 'Lab' }],
        },
      });
    }
    if (url.pathname === '/api/auth/pairing-proof')
      return Response.json({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000, cookie: COOKIE });
    if (url.pathname === '/api/auth/sign-out') return Response.json({ success: true });
    throw new Error(`Unexpected path: ${url.pathname}`);
  });
  const options = { issuer: ISSUER, fetch: request as typeof fetch };
  return {
    account: createBrowserAccount(options),
    options,
    calls,
    allow: () => {
      allow = true;
    },
    holdBootstrap: () => {
      holdBootstrap = true;
    },
    releaseBootstrap: () => release?.(),
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe('process-only browser account', () => {
  it('keeps credentials in Node memory, returns detached status/proof, and starts signed out in a new instance', async () => {
    const f = fixture();
    const start = await f.account.begin();
    expect(start).toEqual({
      code: 'ABCD-1234',
      url: `${ISSUER}/api/auth/browser/device?user_code=ABCD1234`,
      expiresAt: expect.any(Number),
    });
    expect(JSON.stringify(start)).not.toContain('private-device-code');
    f.allow();
    await vi.advanceTimersByTimeAsync(1_000);
    const state = await f.account.state();
    expect(state).toMatchObject({ account: { signedIn: true, issuer: ISSUER, cloud: false, org: 'team' } });
    expect(state.pending).toBeUndefined();
    const proof = await f.account.pairingProof({ requestId: 'pending', hostPublicKey: 'h'.repeat(91) });
    expect(proof.proof).toBe('a'.repeat(64));
    expect(JSON.stringify({ state, proof })).not.toContain(COOKIE);
    state.account.email = 'changed by the page';
    expect((await f.account.state()).account.email).toBe('member@example.com');
    const restarted = createBrowserAccount(f.options);
    expect(await restarted.state()).toEqual({
      account: { signedIn: false, verified: true, verification: 'signed_out', offline: false, issuer: ISSUER },
    });
    await f.account.close();
    await restarted.close();
    await expect(f.account.state()).rejects.toThrow('closed');
    expect(f.calls.every((call) => call.path.startsWith('/api/auth/'))).toBe(true);
  });

  it.each(['cancel', 'signOut', 'close'] as const)(
    'cannot restore a cancelled account from a late bootstrap after %s',
    async (action) => {
      const f = fixture();
      f.holdBootstrap();
      await f.account.begin();
      f.allow();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.calls.some((call) => call.path === '/api/auth/bootstrap')).toBe(true);
      await f.account[action]();
      f.releaseBootstrap();
      await vi.advanceTimersByTimeAsync(0);
      if (action === 'close') await expect(f.account.state()).rejects.toThrow('closed');
      else {
        expect(await f.account.state()).toEqual({
          account: { signedIn: false, verified: true, verification: 'signed_out', offline: false, issuer: ISSUER },
        });
        await f.account.close();
      }
      expect(f.calls.some((call) => call.path === '/api/auth/sign-out' && call.cookie === COOKIE)).toBe(true);
    },
  );

  it.each(['cancel', 'signOut', 'close'] as const)('discards a late begin after %s', async (action) => {
    const f = fixture();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const account = createBrowserAccount({
      ...f.options,
      fetch: async (input, init) => {
        const response = await f.options.fetch(input, init);
        await held;
        return response;
      },
    });
    const refused = expect(account.begin()).rejects.toThrow('cancelled');
    await account[action]();
    release();
    await refused;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls.some((call) => call.path === '/api/auth/device/token')).toBe(false);
    if (action !== 'close') {
      expect(await account.state()).toEqual({
        account: { signedIn: false, verified: true, verification: 'signed_out', offline: false, issuer: ISSUER },
      });
      await account.close();
    }
  });

  it('revokes a credential when waiting fails and leaves a retryable signed-out state', async () => {
    const f = fixture();
    const account = createBrowserAccount({
      ...f.options,
      fetch: async (input, init) => {
        if ((input instanceof Request ? input.url : input.toString()).endsWith('/bootstrap'))
          throw new Error('unavailable');
        return f.options.fetch(input, init);
      },
    });
    f.allow();
    await account.begin();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await account.state()).toEqual({
      account: { signedIn: false, verified: true, verification: 'signed_out', offline: false, issuer: ISSUER },
      error: 'Sign-in did not finish. Try again.',
    });
    expect(f.calls.some((call) => call.path === '/api/auth/sign-out' && call.cookie === COOKIE)).toBe(true);
    await account.begin();
    await account.close();
  });

  it('refuses overlapping starts and cancelling stops polling without issuing a browser credential', async () => {
    const f = fixture();
    await f.account.begin();
    await expect(f.account.begin()).rejects.toThrow('already pending');
    await f.account.cancel();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.calls.some((call) => call.path === '/api/auth/device/token')).toBe(false);
    expect(await f.account.state()).toEqual({
      account: { signedIn: false, verified: true, verification: 'signed_out', offline: false, issuer: ISSUER },
    });
    await f.account.close();
  });

  it('preserves a durable store credential on close({ preserveCredential: true }) and restores across restart', async () => {
    const f = fixture();
    let stored: string | undefined;
    const store = {
      load: async () => stored,
      save: async (value: string) => {
        stored = value;
      },
      clear: async () => {
        stored = undefined;
      },
      clearIfMatches: async (expectedRecordId: string) => {
        if (!stored) return false;
        const parsed = JSON.parse(stored) as { recordId?: string };
        if (parsed.recordId !== expectedRecordId) return false;
        stored = undefined;
        return true;
      },
    };
    const first = createBrowserAccount({ ...f.options, store });
    await first.begin();
    f.allow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await first.state()).account).toMatchObject({
      signedIn: true,
      verified: true,
      offline: false,
      org: 'team',
    });
    await first.close({ preserveCredential: true });
    expect(stored).toBeDefined();
    expect(f.calls.some((call) => call.path === '/api/auth/sign-out')).toBe(false);

    const second = createBrowserAccount({ ...f.options, store });
    const restored = await second.restore();
    expect(restored).toMatchObject({ signedIn: true, verified: true, offline: false, org: 'team' });
    await second.close();
    expect(stored).toBeUndefined();
    expect(f.calls.some((call) => call.path === '/api/auth/sign-out')).toBe(true);
  });

  it('does not let a late cancelled callback on a shared store clobber a replacement login', async () => {
    const f = fixture();
    let stored: string | undefined;
    const store = {
      load: async () => stored,
      save: async (value: string) => {
        stored = value;
      },
      clear: async () => {
        stored = undefined;
      },
      clearIfMatches: async (expectedRecordId: string) => {
        if (!stored) return false;
        const parsed = JSON.parse(stored) as { recordId?: string };
        if (parsed.recordId !== expectedRecordId) return false;
        stored = undefined;
        return true;
      },
    };
    const account = createBrowserAccount({ ...f.options, store });
    f.holdBootstrap();
    await account.begin();
    f.allow();
    await vi.advanceTimersByTimeAsync(1_000);
    // Cancel the first attempt while its bootstrap is still in flight, then start and complete a second login.
    await account.cancel();
    // Release the first attempt's held bootstrap; it should not overwrite or clear the second login.
    const secondLogin = createBrowserAccount({
      issuer: ISSUER,
      store,
      fetch: async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname === '/api/auth/bootstrap') {
          return Response.json({
            cloud: false,
            session: {
              userId: 'second',
              email: 'second@example.com',
              org: 'team-2',
              orgName: 'Lab 2',
              orgs: [{ org: 'team-2', name: 'Lab 2' }],
            },
          });
        }
        return f.options.fetch(input, init);
      },
    });
    await secondLogin.begin();
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await secondLogin.state()).account).toMatchObject({
      signedIn: true,
      email: 'second@example.com',
      org: 'team-2',
    });

    f.releaseBootstrap();
    await vi.advanceTimersByTimeAsync(0);
    expect((await secondLogin.state()).account).toMatchObject({
      signedIn: true,
      email: 'second@example.com',
      org: 'team-2',
    });
    await account.close({ preserveCredential: true });
    await secondLogin.close();
  });
});

describe('fetchHostInventories', () => {
  it('returns an empty list without calling fetch when there are no targets', async () => {
    const request = vi.fn<typeof fetch>();
    expect(await fetchHostInventories([], { fetch: request })).toEqual([]);
    expect(request).not.toHaveBeenCalled();
  });

  it('bounds concurrent fan-out to the default limit of 8 and preserves target order', async () => {
    let active = 0;
    let peak = 0;
    const targets = Array.from({ length: 20 }, (_, index) => ({
      origin: `https://host-${index}.example`,
      headers: { authorization: `Bearer token-${index}` },
    }));
    const request = vi.fn<typeof fetch>(async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      await Promise.resolve();
      await Promise.resolve();
      const url = new URL(input instanceof Request ? input.url : input);
      const id = url.hostname.split('.')[0]!;
      active -= 1;
      return Response.json({ networkId: 'net-1', hostId: id, webPlugins: {} });
    });

    const results = await fetchHostInventories(targets, { fetch: request });

    expect(DEFAULT_HOST_INVENTORY_CONCURRENCY).toBe(8);
    expect(peak).toBe(8);
    expect(results).toHaveLength(20);
    expect(results.map((item) => item?.hostId)).toEqual(targets.map((_, index) => `host-${index}`));
  });

  it('respects configurable concurrency limits', async () => {
    let active = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    const targets = Array.from({ length: 5 }, (_, index) => ({
      origin: `https://host-${index}.example`,
      headers: {},
    }));
    const request = vi.fn<typeof fetch>(async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => {
        gates.push(resolve);
      });
      const url = new URL(input instanceof Request ? input.url : input);
      active -= 1;
      return Response.json({ networkId: 'net-1', hostId: url.hostname, webPlugins: {} });
    });

    const promise = fetchHostInventories(targets, { concurrency: 2, fetch: request });
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    expect(peak).toBe(2);

    for (const _target of targets) {
      await vi.waitFor(() => expect(gates.length).toBeGreaterThan(0));
      gates.shift()!();
    }

    const results = await promise;
    expect(peak).toBe(2);
    expect(results.map((item) => item?.hostId)).toEqual(targets.map((_, index) => `host-${index}.example`));
  });

  it('cancels response bodies on non-ok responses and invalid origins without failing healthy targets', async () => {
    const cancel = vi.fn(async () => undefined);
    const failedResponse = new Response(
      new ReadableStream({
        cancel,
      }),
      { status: 503 },
    );
    const request = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === 'bad.example') return failedResponse;
      return Response.json({ networkId: 'net-1', hostId: 'good', webPlugins: {} });
    });

    const results = await fetchHostInventories(
      [
        { origin: 'https://bad.example', headers: {} },
        { origin: 'not-a-valid-url', headers: {} },
        { origin: 'https://good.example', headers: {} },
      ],
      { fetch: request },
    );

    expect(cancel).toHaveBeenCalledTimes(1);
    expect(results).toEqual([undefined, undefined, { networkId: 'net-1', hostId: 'good', webPlugins: {} }]);
  });

  it('stops starting queued targets when the caller signal aborts', async () => {
    const controller = new AbortController();
    let seen = 0;
    const request = vi.fn<typeof fetch>(async () => {
      seen += 1;
      controller.abort();
      return Response.json({ networkId: 'net-1', hostId: 'first', webPlugins: {} });
    });

    const results = await fetchHostInventories(
      [
        { origin: 'https://one.example', headers: {} },
        { origin: 'https://two.example', headers: {} },
        { origin: 'https://three.example', headers: {} },
      ],
      { concurrency: 1, signal: controller.signal, fetch: request },
    );

    expect(seen).toBe(1);
    expect(results[0]?.hostId).toBe('first');
    expect(results[1]).toBeUndefined();
    expect(results[2]).toBeUndefined();
  });

  it('rejects non-positive concurrency and timeoutMs values', async () => {
    const targets = [{ origin: 'https://one.example', headers: {} }];
    await expect(fetchHostInventories(targets, { concurrency: 0 })).rejects.toThrow(RangeError);
    await expect(fetchHostInventories(targets, { concurrency: 1.5 })).rejects.toThrow(RangeError);
    await expect(fetchHostInventories(targets, { timeoutMs: 0 })).rejects.toThrow(RangeError);
  });
});
