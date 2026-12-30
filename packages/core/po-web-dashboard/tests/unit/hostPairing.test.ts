import { createHostHandshake } from '@agimon-ai/po-web-security/node';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { openHostSignIn, selectedHostAccount } from '../../src/web/features/settings/HostPairing';
import { HostPairingView } from '../../src/web/features/settings/HostPairingView';
import {
  createHostBrowserAccount,
  createHostPairingChannels,
  hostPairingPrefix,
  hostPairingStorageKey,
  pairHost,
  readHostPairing,
  signingFingerprint,
  type PairingAccount,
  type PairingAccountStatus,
} from '../../src/web/lib/hostPairing';
import { connectPairedHost, forgetPairedHost, pairedHosts } from '../../src/web/lib/pairedHosts';
import { nodeWebSecurityCrypto } from '../support/nodeCryptoBinding';

const host = { hostKey: 'studio-mac', origin: 'https://studio.example.com', label: 'Studio Mac' };
const hostId = '12345678-1234-4123-8123-123456789012';
const federationKey = createHostHandshake(nodeWebSecurityCrypto).publicKey;
const channelKey = createHostHandshake(nodeWebSecurityCrypto).publicKey;
const signingKey = createHostHandshake(nodeWebSecurityCrypto).publicKey;
const approved = {
  status: 'approved',
  hostPublicKey: channelKey,
  federationHost: { hostId, hostPublicKey: federationKey },
  bundleTrust: { publicKey: signingKey, revision: 1 },
};
function fixture() {
  const account: PairingAccount = {
    state: vi.fn(async () => ({
      account: { signedIn: true, issuer: host.origin, org: 'team-a', email: 'maya@example.com' },
    })),
    team: vi.fn(async () => ({ id: 'team-a', members: [] })),
    proof: vi.fn(async () => ({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 })),
    signIn: vi.fn(async () => ({ code: 'ABCD-EFGH', url: `${host.origin}/signin` })),
    cancel: vi.fn(async () => undefined),
    signOut: vi.fn(async () => undefined),
  };
  const request = vi.fn(async (path: string) =>
    Response.json(
      path.endsWith('/pair')
        ? { requestId: 'request-one', accountRequired: true, hostPublicKey: federationKey }
        : path.includes('/status?')
          ? approved
          : { status: 'pending' },
    ),
  );
  const controller = new AbortController();
  return {
    account,
    request,
    controller,
    options: { host, account, request, signal: controller.signal, code: ' 123456 ' },
  };
}
afterEach(() => {
  for (const entry of pairedHosts()) forgetPairedHost(entry.host);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('member host pairing', () => {
  it('binds the narrow issuer proof before polling for separate approval and distinguishes the channel key', async () => {
    const f = fixture();
    const waiting = vi.fn();
    const grant = await pairHost({ ...f.options, waiting });
    expect(f.account.proof).toHaveBeenCalledWith({ requestId: 'request-one', hostPublicKey: federationKey });
    expect(f.request.mock.calls.map(([path]) => path)).toEqual([
      '/hosts/studio-mac/api/remote/pair',
      '/hosts/studio-mac/api/remote/pair/account',
      '/hosts/studio-mac/api/remote/pair/status?request=request-one',
    ]);
    expect(waiting).toHaveBeenCalledOnce();
    expect(grant).toEqual({
      hostId,
      channelKey,
      signingKey,
      revision: 1,
      fingerprint: await signingFingerprint(signingKey),
    });
  });
  it.each([
    { signedIn: false, issuer: host.origin, org: 'team-a' },
    { signedIn: true, issuer: 'https://other.example', org: 'team-a' },
    { signedIn: true, issuer: host.origin, org: '' },
  ])('refuses missing sign-in, team or a different issuer before claiming', async (status) => {
    const f = fixture();
    f.account.state = vi.fn(async () => ({ account: status }));
    await expect(pairHost(f.options)).rejects.toThrow('Sign in to this host');
    expect(f.request).not.toHaveBeenCalled();
    expect(f.account.proof).not.toHaveBeenCalled();
  });
  it('refuses a roster for another selected team', async () => {
    const f = fixture();
    f.account.team = async () => ({ id: 'team-b', members: [] });
    await expect(pairHost(f.options)).rejects.toThrow('selected host team');
    expect(f.request).not.toHaveBeenCalled();
  });
  it('does not bind after the account changes while obtaining proof', async () => {
    const f = fixture();
    f.account.proof = async () => {
      f.account.state = async () => ({ account: { signedIn: true, issuer: host.origin, org: 'team-b' } });
      return { proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 };
    };
    await expect(pairHost(f.options)).rejects.toThrow('account changed');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('rejects expired proof before binding', async () => {
    const f = fixture();
    f.account.proof = async () => ({ proof: 'a'.repeat(64), expiresAt: Date.now() - 1 });
    await expect(pairHost(f.options)).rejects.toThrow('expired');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('does not mistake proxy labels for canonical host identity', async () => {
    const f = fixture();
    f.request.mockImplementation(async (path) =>
      Response.json(
        path.includes('/status?')
          ? { ...approved, federationHost: { hostId: host.hostKey, hostPublicKey: federationKey } }
          : path.endsWith('/pair')
            ? { requestId: 'r', accountRequired: true, hostPublicKey: federationKey }
            : {},
      ),
    );
    await expect(pairHost(f.options)).rejects.toThrow('invalid signing trust or identity');
  });
  it.each(['denied', 'expired', 'consumed'])('handles %s without granting access', async (status) => {
    const f = fixture();
    const original = f.request.getMockImplementation()!;
    f.request.mockImplementation((path) =>
      path.includes('/status?') ? Promise.resolve(Response.json({ status })) : original(path),
    );
    await expect(pairHost(f.options)).rejects.toThrow('expired or was denied');
  });
  it('suppresses late proof completion after cancellation even if the bridge ignores AbortSignal', async () => {
    const f = fixture();
    f.account.proof = async () => {
      f.controller.abort(new Error('Closed pairing'));
      return { proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 };
    };
    await expect(pairHost(f.options)).rejects.toThrow('Closed pairing');
    expect(f.request).toHaveBeenCalledTimes(1);
  });
  it('handles network errors without a plaintext fallback', async () => {
    const f = fixture();
    f.request.mockRejectedValue(new Error('offline'));
    await expect(pairHost(f.options)).rejects.toThrow('offline');
  });
});

describe('pairing storage and per-host capabilities', () => {
  it('isolates public pairing records by proxy key and origin, never po.channelKey', async () => {
    const grant = await pairHost(fixture().options);
    const values = new Map([[hostPairingStorageKey(host), JSON.stringify(grant)]]);
    const storage = { getItem: (key: string) => values.get(key) ?? null };
    expect(readHostPairing(host, storage)).toEqual(grant);
    expect(readHostPairing({ ...host, origin: 'https://different.example' }, storage)).toBeUndefined();
    expect(readHostPairing({ ...host, hostKey: 'other-proxy' }, storage)).toBeUndefined();
    expect(values.has('po.channelKey')).toBe(false);
    expect(readHostPairing(host, { getItem: () => 'not JSON' })).toBeUndefined();
    expect(
      readHostPairing(host, {
        getItem: () => {
          throw new Error('storage denied');
        },
      }),
    ).toBeUndefined();
  });
  it('validates proxy keys separately and refuses insecure or ambiguous origins', () => {
    expect(hostPairingPrefix(host)).toBe('/hosts/studio-mac');
    for (const candidate of [
      { ...host, hostKey: '../wrong' },
      { ...host, origin: 'http://host.example' },
      { ...host, origin: `${host.origin}/path` },
    ])
      expect(() => hostPairingPrefix(candidate)).toThrow();
  });
  it('creates independent scoped channels for each host and invalidates only one host', async () => {
    const request = vi.fn(async () => Response.json({ ok: true }));
    const first = createHostPairingChannels(host, request);
    const second = createHostPairingChannels({ ...host, hostKey: 'other', origin: 'https://other.example' }, request);
    await expect(first.http.fetch('/api/workspaces')).rejects.toThrow();
    const grant = await pairHost(fixture().options);
    await first.restore(grant);
    await second.restore(grant);
    expect(request.mock.calls).toHaveLength(6);
    first.invalidate();
    await expect(first.protocol.sealText('message')).rejects.toThrow();
    await expect(second.protocol.sealText('message')).resolves.not.toBe('message');
  });
  it('stops a revoked host without invalidating other hosts', async () => {
    const first = createHostPairingChannels(host, async () => new Response('', { status: 403 }));
    const signInRequired = vi.fn();
    first.onSignInRequired(signInRequired);
    await expect(first.restore(await pairHost(fixture().options))).rejects.toThrow('needs pairing again');
    expect(signInRequired).toHaveBeenCalledOnce();
    await expect(first.protocol.sealText('message')).rejects.toThrow();
  });
  it('does not reconnect a host removed while a channel handshake is completing', async () => {
    const grant = await pairHost(fixture().options);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        forgetPairedHost(host);
        return Response.json({ ok: true });
      }),
    );
    await expect(connectPairedHost(host, grant)).rejects.toThrow('cancelled');
    expect(pairedHosts()).toEqual([]);
  });
  it('does not publish a connection cancelled during a bridge request', async () => {
    const grant = await pairHost(fixture().options);
    const controller = new AbortController();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        controller.abort();
        return Response.json({ ok: true });
      }),
    );
    await expect(connectPairedHost(host, grant, controller.signal)).rejects.toThrow('cancelled');
    expect(pairedHosts()).toEqual([]);
  });
  it('keeps pairing separate from account sign-out and sends no account value to renderer storage', async () => {
    const request = vi.fn(async (_path: string) => Response.json({ account: { signedIn: false } }));
    const browser = createHostBrowserAccount(host, request);
    await browser.signOut();
    expect(request.mock.calls[0]?.[0]).toBe('/api/hosts/studio-mac/account/sign-out');
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe('Desktop selected-host account', () => {
  function desktop(issuer: string) {
    return {
      status: vi.fn(async (): Promise<PairingAccountStatus> => ({ signedIn: true, issuer, org: 'team-a' })),
      signIn: vi.fn(async () => ({ code: 'ABCD', url: `${issuer}/signin` })),
      openSignIn: vi.fn(async () => undefined),
      waitForSignIn: vi.fn(async () => ({ signedIn: true })),
      cancelSignIn: vi.fn(async () => undefined),
      signOut: vi.fn(async () => undefined),
      pairingProof: vi.fn(async () => ({ proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 })),
      team: vi.fn(async () => ({ id: 'team-a', members: [] })),
    };
  }
  it('uses Desktop proof only for a matching issuer and selected team', async () => {
    const d = desktop(host.origin);
    const selected = await selectedHostAccount(host, fixture().account, d);
    expect(selected.desktop).toBe(true);
    await selected.account.proof({ requestId: 'r', hostPublicKey: federationKey });
    expect(d.pairingProof).toHaveBeenCalledOnce();
    d.status.mockResolvedValue({ signedIn: true, issuer: 'https://different.example', org: 'team-a' });
    await expect(selected.account.proof({ requestId: 'r', hostPublicKey: federationKey })).rejects.toThrow(
      'account changed',
    );
    expect(d.pairingProof).toHaveBeenCalledTimes(1);
  });
  it('signs in natively when the signed-out configured issuer matches and pins the resulting team', async () => {
    const d = desktop(host.origin);
    d.status.mockResolvedValue({ signedIn: false, issuer: host.origin });
    let complete!: () => void;
    d.waitForSignIn.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = () => resolve({ signedIn: true });
        }),
    );
    const browser = fixture().account;
    const selected = await selectedHostAccount(host, browser, d);
    expect(selected.desktop).toBe(true);
    const started = await selected.account.signIn();
    expect(d.waitForSignIn).toHaveBeenCalledOnce();
    expect((await selected.account.state()).pending).toEqual(started);
    d.status.mockResolvedValue({ signedIn: true, issuer: host.origin, org: 'team-a' });
    complete();
    await vi.waitFor(async () => expect((await selected.account.state()).pending).toBeUndefined());
    await selected.account.team();
    await selected.account.proof({ requestId: 'r', hostPublicKey: federationKey });
    expect(browser.signIn).not.toHaveBeenCalled();
    d.status.mockResolvedValue({ signedIn: true, issuer: host.origin, org: 'team-b' });
    await expect(selected.account.team()).rejects.toThrow('account changed');
    expect(d.team).toHaveBeenCalledOnce();
  });
  it('ignores a stale native wait rejection after cancellation', async () => {
    const d = desktop(host.origin);
    d.status.mockResolvedValue({ signedIn: false, issuer: host.origin });
    let fail!: (reason: Error) => void;
    d.waitForSignIn.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const { account } = await selectedHostAccount(host, fixture().account, d);
    await account.signIn();
    await account.cancel();
    fail(new Error('late native failure'));
    await Promise.resolve();
    expect(await account.state()).toEqual({
      account: { signedIn: false, issuer: host.origin },
      pending: undefined,
      error: undefined,
    });
    expect(d.cancelSignIn).toHaveBeenCalledOnce();
  });
  it('surfaces native wait errors and allows sign-in again', async () => {
    const d = desktop(host.origin);
    d.status.mockResolvedValue({ signedIn: false, issuer: host.origin });
    d.waitForSignIn.mockRejectedValue(new Error('Sign-in was denied.'));
    const { account } = await selectedHostAccount(host, fixture().account, d);
    await account.signIn();
    await vi.waitFor(async () => expect((await account.state()).error).toBe('Sign-in was denied.'));
    expect((await account.state()).pending).toBeUndefined();
    await account.signIn();
    expect(d.signIn).toHaveBeenCalledTimes(2);
  });
  it('rechecks the team after a native roster or proof callback and keeps pairing separate from sign-out', async () => {
    const d = desktop(host.origin);
    const { account } = await selectedHostAccount(host, fixture().account, d);
    d.team.mockImplementationOnce(async () => {
      d.status.mockResolvedValue({ signedIn: true, issuer: host.origin, org: 'team-b' });
      return { id: 'team-a', members: [] };
    });
    await expect(account.team()).rejects.toThrow('account changed');
    d.status.mockResolvedValue({ signedIn: true, issuer: host.origin, org: 'team-a' });
    d.pairingProof.mockImplementationOnce(async () => {
      d.status.mockResolvedValue({ signedIn: false, issuer: host.origin });
      return { proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 };
    });
    await expect(account.proof({ requestId: 'r', hostPublicKey: federationKey })).rejects.toThrow('account changed');
    await account.signOut();
    expect(d.signOut).not.toHaveBeenCalled();
    expect(d.cancelSignIn).not.toHaveBeenCalled();
    await expect(account.state()).rejects.toThrow('account changed');
  });
  it('only cancels the host attempt when disconnecting during native sign-in', async () => {
    const d = desktop(host.origin);
    d.status.mockResolvedValue({ signedIn: false, issuer: host.origin });
    d.waitForSignIn.mockImplementation(() => new Promise(() => {}));
    const { account } = await selectedHostAccount(host, fixture().account, d);
    const started = await account.signIn();
    await account.signOut();
    await account.cancel();
    expect(d.cancelSignIn).toHaveBeenCalledExactlyOnceWith(started.code);
    expect(d.signOut).not.toHaveBeenCalled();
  });
  it('allows retry after a neutral noopener return and refuses another issuer', () => {
    const open = vi.fn(() => null);
    vi.stubGlobal('window', { open });
    const url = host.origin + '/signin';
    openHostSignIn(host, 'https://other.example/signin');
    openHostSignIn(host, 'invalid');
    openHostSignIn(host, 'blob:' + host.origin + '/signin');
    expect(open).not.toHaveBeenCalled();
    expect(openHostSignIn(host, url)).toBeUndefined();
    openHostSignIn(host, url);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener,noreferrer');
  });
  it.each([false, true])(
    'uses the process-only fallback for a mismatched Desktop issuer (signed in: %s)',
    async (signedIn) => {
      const browser = fixture().account;
      const d = desktop('https://other.example');
      d.status.mockResolvedValue({ signedIn, issuer: 'https://other.example', org: 'team-a' });
      expect(await selectedHostAccount(host, browser, d)).toEqual({ account: browser, desktop: false });
      expect(d.signIn).not.toHaveBeenCalled();
      expect(d.signOut).not.toHaveBeenCalled();
      expect(d.pairingProof).not.toHaveBeenCalled();
    },
  );
  it('never sends the wrong Desktop issuer proof to a selected host', async () => {
    const browser = fixture().account;
    const d = desktop('https://other.example');
    expect(await selectedHostAccount(host, browser, d)).toEqual({ account: browser, desktop: false });
    expect(d.pairingProof).not.toHaveBeenCalled();
  });
});

describe('approved pairing view', () => {
  it('keeps neutral open and copy actions separate from pairing', () => {
    const html = renderToStaticMarkup(
      createElement(HostPairingView, {
        stage: 'sign-in',
        signInUrl: host.origin + '/signin',
        verificationCode: 'ABCD',
      }),
    );
    for (const text of [
      'Step 1: Sign in to your account',
      'Open sign-in page',
      'Copy sign-in link',
      'Waiting for sign-in',
    ])
      expect(html).toContain(text);
    expect(html).not.toContain('blocked');
    expect(html).not.toContain('Step 2');
    expect(renderToStaticMarkup(createElement(HostPairingView, { stage: 'code' }))).toContain('Step 2: Pair this host');
  });
  it('renders approval separately from sign-in and provides a named code field', () => {
    const approval = renderToStaticMarkup(createElement(HostPairingView, { stage: 'approval' }));
    expect(approval).toContain('Signing in has not granted computer access.');
    expect(approval).toContain('Your local sessions and other hosts stay connected.');
    const code = renderToStaticMarkup(createElement(HostPairingView, { stage: 'code' }));
    expect(code).toContain('Pairing code');
    expect(code).toContain('disabled');
  });
  it.each(['signed-out', 'sign-in', 'code', 'failure', 'approval', 'trust', 'connected'] as const)(
    'never renders sample trust data when props are omitted or empty (%s)',
    (stage) => {
      for (const props of [
        { stage },
        { stage, label: '', address: '', email: '', verificationCode: '', fingerprint: '' },
      ]) {
        const html = renderToStaticMarkup(createElement(HostPairingView, props));
        for (const sample of ['Studio Mac', 'studio.example.com', 'maya@example.com', 'WDJB-MJHT', 'a8d0b419'])
          expect(html).not.toContain(sample);
      }
    },
  );
  it('blocks trust until a fingerprint is present', () => {
    const html = renderToStaticMarkup(createElement(HostPairingView, { stage: 'trust' }));
    expect(html).toContain('Loading fingerprint');
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Trust and continue/u);
  });
  it('offers Cancel sign-in only when the caller can abort', () => {
    expect(renderToStaticMarkup(createElement(HostPairingView, { stage: 'sign-in' }))).not.toContain('Cancel sign-in');
    expect(
      renderToStaticMarkup(createElement(HostPairingView, { stage: 'sign-in', onCancelSignIn: () => undefined })),
    ).toContain('Cancel sign-in');
  });
});
