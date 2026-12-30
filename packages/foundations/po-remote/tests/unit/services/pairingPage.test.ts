import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';

import { pairingPageHtml } from '../../../src/services/pairingPage';

describe('pairingPageHtml', () => {
  it('keeps the hub pairing page unchanged unless fragment trust is asked for', () => {
    const page = pairingPageHtml({ nonce: 'n' });
    expect(page).not.toContain('data-fragment-trust');
    expect(page).toContain('<section id="scanner">');
  });

  it('marks a self-hosted page for fragment-only trust and hides the scanner', () => {
    const page = pairingPageHtml({ nonce: 'n', fragmentTrust: true });
    expect(page).toContain('data-fragment-trust="1"');
    expect(page).toContain('<section id="scanner" hidden>');
    // The page still loads the package-owned PWA bootstrap and nothing else.
    expect(page).toContain('<script type="module" src="/pwa/pwa.js"></script>');
    expect(page).not.toContain('data-local-signer="A');
  });
});

function pairingBrowser(
  input: {
    account?: boolean;
    signedIn?: boolean;
    resume?: string;
    proofStatus?: number;
    issuer?: string;
    hash?: string;
  } = {},
) {
  const origin = 'https://team.example';
  const nodes = new Map<
    string,
    { hidden: boolean; textContent: string; className: string; addEventListener: ReturnType<typeof vi.fn> }
  >();
  const storage = new Map(input.resume ? [['po.pairing.resume', input.resume]] : []);
  const location = {
    hash: input.hash ?? (input.resume ? '' : '#c=12345678'),
    pathname: '/pair',
    origin,
    replace: vi.fn(),
  };
  const fetch = vi.fn(async (url: string) => {
    if (url === '/api/auth/bootstrap')
      return Response.json({ issuer: input.issuer ?? origin, session: input.signedIn ? { org: 'team' } : null });
    if (url === '/api/remote/pair') return Response.json({ requestId: 'pending', hostPublicKey: 'h'.repeat(91) });
    if (url === '/api/auth/pairing-proof')
      return Response.json(
        { proof: 'a'.repeat(64), expiresAt: Date.now() + 60_000 },
        { status: input.proofStatus ?? 200 },
      );
    if (url === '/api/remote/pair/account') return Response.json({ status: 'pending' }, { status: 202 });
    if (url.startsWith('/api/remote/pair/status?')) return Response.json({ status: 'denied' });
    throw new Error(`Unexpected request: ${url}`);
  });
  const page = pairingPageHtml({ nonce: 'n', accountPairing: input.account ?? true });
  runInNewContext(/<script nonce="n">([\s\S]*?)<\/script>/u.exec(page)![1], {
    URLSearchParams,
    location,
    history: { replaceState: vi.fn() },
    fetch,
    navigator: {},
    window: { addEventListener: vi.fn() },
    setTimeout: (done: () => void) => {
      done();
      return 1;
    },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    document: {
      body: { dataset: { accountPairing: input.account === false ? undefined : '1' } },
      getElementById: (id: string) => {
        if (!nodes.has(id)) nodes.set(id, { hidden: true, textContent: '', className: '', addEventListener: vi.fn() });
        return nodes.get(id);
      },
    },
  });
  return { fetch, location, storage, nodes };
}

describe('the account pairing client', () => {
  it('signs in before claiming and keeps a short-lived pairing code in this tab, never in the sign-in URL', async () => {
    const browser = pairingBrowser();
    await vi.waitFor(() =>
      expect(browser.location.replace).toHaveBeenCalledWith('/api/auth/browser/team?next=%2Fpair'),
    );
    expect(browser.fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(browser.storage.get('po.pairing.resume')!)).toMatchObject({ code: '12345678' });
    expect(browser.location.replace.mock.calls[0][0]).not.toContain('12345678');
  });

  it('resumes once, binds the proof to the claimed host, then waits for separate host approval', async () => {
    const browser = pairingBrowser({
      signedIn: true,
      resume: JSON.stringify({ code: '12345678', expiresAt: Date.now() + 60_000 }),
    });
    await vi.waitFor(() => expect(browser.nodes.get('state')?.textContent).toBe('The host denied this device.'));
    expect(browser.storage.has('po.pairing.resume')).toBe(false);
    expect(browser.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/auth/bootstrap',
      '/api/remote/pair',
      '/api/auth/pairing-proof',
      '/api/remote/pair/account',
      '/api/remote/pair/status?request=pending',
    ]);
    const calls = browser.fetch.mock.calls as unknown as [string, RequestInit][];
    expect(JSON.parse(calls[1][1].body as string)).toEqual({ code: '12345678', accountRequired: true });
    expect(JSON.parse(calls[2][1].body as string)).toEqual({ requestId: 'pending', hostPublicKey: 'h'.repeat(91) });
    expect(calls[2][1].headers).toMatchObject({ 'x-po-csrf': '1' });
    expect(JSON.parse(calls[3][1].body as string)).toEqual({ requestId: 'pending', proof: 'a'.repeat(64) });
    expect(browser.location.replace).not.toHaveBeenCalled();
  });

  it.each([{ issuer: 'https://elsewhere.example' }, { proofStatus: 401 }])(
    'stops before binding or polling when account verification fails: %j',
    async (failure) => {
      const browser = pairingBrowser({ signedIn: true, ...failure });
      await vi.waitFor(() => expect(browser.nodes.get('state')?.className).toBe('state bad'));
      expect(
        browser.fetch.mock.calls.some(([url]) => url === '/api/remote/pair/account' || url.includes('/status?')),
      ).toBe(false);
      expect(browser.nodes.get('manual')?.hidden).toBe(false);
    },
  );

  it('waits on a no-code landing without a passkey prompt or an alarm tone', async () => {
    const browser = pairingBrowser({ account: false, hash: '' });
    await vi.waitFor(() => expect(browser.nodes.get('manual')?.hidden).toBe(false));
    expect(browser.nodes.get('state')?.className).toBe('state ');
    expect(browser.fetch).not.toHaveBeenCalled();
  });

  it('keeps personal QR pairing account-free', async () => {
    const browser = pairingBrowser({ account: false });
    await vi.waitFor(() => expect(browser.nodes.get('state')?.textContent).toBe('The host denied this device.'));
    expect(browser.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/remote/pair',
      '/api/remote/pair/status?request=pending',
    ]);
  });
});
