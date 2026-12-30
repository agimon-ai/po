import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => 'PublicKeyCredential' in globalThis,
  startAuthentication: vi.fn(async () => ({ id: 'authenticated' })),
  startRegistration: vi.fn(async () => ({ id: 'registered' })),
}));
import {
  assertionFor,
  assertionOutcomeFor,
  fetchWithStepUpForHost,
  fetchWithStepUpOutcome,
  passkeysAvailable,
  registerPasskey,
  signInWithPasskey,
} from '../../../src/services/passkeyClient';
import { bindBrowserTransport } from '../../../src/services/sealedTransport';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(globalThis, 'PublicKeyCredential');
});

describe('without passkey support', () => {
  it('says so rather than failing mid-ceremony', async () => {
    // Node has no WebAuthn, which is the same shape as a browser that lacks it.
    expect(passkeysAvailable()).toBe(false);
    await expect(registerPasskey()).resolves.toEqual({
      ok: false,
      error: 'This browser has no passkey support.',
    });
    await expect(signInWithPasskey(() => undefined)).resolves.toEqual({
      ok: false,
      error: 'This browser has no passkey support.',
    });
  });

  it('produces no assertion, so a gated action simply does not proceed', async () => {
    await expect(assertionFor('session.create')).resolves.toBeUndefined();
  });
});

describe('when the hub will not start a ceremony', () => {
  it('reports the tunnel cannot carry a passkey', async () => {
    // Stubbing only the capability check: the ceremony itself needs a real
    // authenticator, and the branch worth pinning is the refusal before it.
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    globalThis.fetch = vi.fn(async () => new Response('{"error":"no"}', { status: 409 })) as unknown as typeof fetch;

    const registered = await registerPasskey();
    expect(registered.ok).toBe(false);
    if (registered.ok) return;
    expect(registered.error).toContain('unavailable');

    const signedIn = await signInWithPasskey(() => undefined);
    expect(signedIn.ok).toBe(false);
    if (signedIn.ok) return;
    expect(signedIn.error).toContain('unavailable');
  });

  it('produces no assertion when the challenge is refused', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 409 })) as unknown as typeof fetch;
    await expect(assertionFor('provider.login')).resolves.toBeUndefined();
  });

  it('produces no assertion when the hub is unreachable', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(assertionFor('provider.logout')).resolves.toBeUndefined();
  });
});

describe('isolated ceremonies', () => {
  it.each([
    [registerPasskey, '/passkeys/register/begin', '/passkeys/register/finish', 'registered'],
    [signInWithPasskey, '/passkeys/authenticate/begin', '/passkeys/authenticate/finish', 'authenticated'],
  ] as const)(
    'returns the ceremony ID with the response for %s',
    async (run, beginRoute, finishRoute, credentialId) => {
      Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
      const remember = vi.fn();
      const calls: Array<{ url: string; body: string | undefined }> = [];
      globalThis.fetch = vi.fn(async (input, init) => {
        const url = String(input);
        calls.push({ url, body: typeof init?.body === 'string' ? init.body : undefined });
        if (url.endsWith(beginRoute)) {
          return new Response(JSON.stringify({ ceremonyId: 'ceremony-1', options: { challenge: 'challenge' } }));
        }
        const result = run === signInWithPasskey ? { hostPublicKey: 'host-key' } : {};
        return new Response(JSON.stringify(result));
      }) as unknown as typeof fetch;

      await expect(run === signInWithPasskey ? signInWithPasskey(remember) : registerPasskey()).resolves.toEqual({
        ok: true,
      });
      const finish = calls.find((call) => call.url.endsWith(finishRoute));
      expect(finish).toBeDefined();
      expect(JSON.parse(finish?.body ?? '{}')).toEqual({
        ceremonyId: 'ceremony-1',
        response: { id: credentialId },
      });
      if (run === signInWithPasskey) expect(remember).toHaveBeenCalledWith('host-key');
    },
  );

  it('keeps a named host’s write, challenge and authorized retry on that host', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    const unrelated = vi.fn(async () => new Response(null, { status: 500 }));
    globalThis.fetch = unrelated as typeof fetch;
    const route = '/api/plugins/profile/management/default';
    const send = vi.fn(async (input: string, init?: RequestInit) => {
      if (input === '/api/remote/challenge') {
        return Response.json({ ceremonyId: 'on-host', options: { challenge: 'challenge' } });
      }
      return new Headers(init?.headers).has('x-po-assertion')
        ? Response.json({ revision: 'next' })
        : Response.json({ action: 'settings.write' }, { status: 401 });
    });
    const hostId = 'cf3e8edf-19c5-43c7-b881-07209abaafc2';
    const release = bindBrowserTransport({ fetch: send, active: () => true }, hostId);
    try {
      const response = await fetchWithStepUpForHost(hostId)(route, {
        method: 'PUT',
        body: '{}',
      });
      expect(response.status).toBe(200);
      expect(send.mock.calls.map(([input]) => input)).toEqual([route, '/api/remote/challenge', route]);
      expect(send.mock.calls[2]?.[1]?.body).toBe('{}');
      expect(unrelated).not.toHaveBeenCalled();
    } finally {
      release();
    }
  });

  it('carries the ceremony ID in a step-up assertion', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ceremonyId: 'step-up-1', options: { challenge: 'challenge' } })),
    ) as unknown as typeof fetch;

    const encoded = await assertionFor('session.create');
    expect(encoded).toBeDefined();
    expect(JSON.parse(Buffer.from(encoded ?? '', 'base64url').toString('utf8'))).toEqual({
      ceremonyId: 'step-up-1',
      response: { id: 'authenticated' },
    });
  });
});

describe('step-up outcomes', () => {
  it('tells unsupported, no passkey, failure and cancellation apart', async () => {
    await expect(assertionOutcomeFor('session.create')).resolves.toEqual({ status: 'unsupported' });

    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 409 })) as unknown as typeof fetch;
    await expect(assertionOutcomeFor('session.create')).resolves.toEqual({ status: 'no-passkey' });

    globalThis.fetch = vi.fn(async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    await expect(assertionOutcomeFor('session.create')).resolves.toEqual({ status: 'failed' });

    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ceremonyId: 'c', options: { challenge: 'x' } })),
    ) as unknown as typeof fetch;
    const { startAuthentication } = await import('@simplewebauthn/browser');
    vi.mocked(startAuthentication).mockRejectedValueOnce(
      Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }),
    );
    await expect(assertionOutcomeFor('session.create')).resolves.toEqual({ status: 'cancelled' });
  });

  it('signals waiting only when the server asks for a gesture, and reports the result', async () => {
    const onWaiting = vi.fn();
    const transport = { fetch: vi.fn(async () => Response.json({ ok: true })) };
    const plain = await fetchWithStepUpOutcome('/x', undefined, { onWaiting, transport: transport as never });
    expect(plain.stepUp).toBeUndefined();
    expect(onWaiting).not.toHaveBeenCalled();

    transport.fetch = vi.fn(async () => Response.json({ action: 'device.revoke' }, { status: 401 }));
    const refused = await fetchWithStepUpOutcome('/x', undefined, { onWaiting, transport: transport as never });
    expect(onWaiting).toHaveBeenCalledOnce();
    expect(refused).toMatchObject({ stepUp: 'unsupported' });
    expect(refused.response.status).toBe(401);
  });

  it('routes step-up challenge and gesture failures to the bound logger without logging cancellations', async () => {
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true });
    const warn = vi.fn();
    const challengeError = new Error('offline');
    globalThis.fetch = vi.fn(async () => {
      throw challengeError;
    }) as unknown as typeof fetch;

    await expect(assertionOutcomeFor('session.create', undefined, { warn })).resolves.toEqual({ status: 'failed' });
    expect(warn).toHaveBeenCalledWith('Step-up challenge failed', { error: challengeError });

    warn.mockClear();
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ceremonyId: 'c', options: { challenge: 'x' } })),
    ) as unknown as typeof fetch;
    const { startAuthentication } = await import('@simplewebauthn/browser');
    const gestureError = new Error('authenticator fault');
    vi.mocked(startAuthentication).mockRejectedValueOnce(gestureError);

    await expect(assertionOutcomeFor('session.create', undefined, { warn })).resolves.toEqual({ status: 'failed' });
    expect(warn).toHaveBeenCalledWith('Step-up gesture failed', { error: gestureError });

    warn.mockClear();
    vi.mocked(startAuthentication).mockRejectedValueOnce(
      Object.assign(new Error('dismissed'), { name: 'NotAllowedError' }),
    );
    await expect(assertionOutcomeFor('session.create', undefined, { warn })).resolves.toEqual({ status: 'cancelled' });
    expect(warn).not.toHaveBeenCalled();
  });
});
