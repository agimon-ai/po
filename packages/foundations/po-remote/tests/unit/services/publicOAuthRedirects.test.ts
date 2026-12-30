import { afterEach, describe, expect, it, vi } from 'vitest';

import { createPublicOAuthRedirects, PUBLIC_OAUTH_CALLBACK_PATH } from '../../../src/services/publicOAuthRedirects';

const VALID_STATE = 'a'.repeat(32);

describe('createPublicOAuthRedirects', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns undefined when public origin is unavailable', () => {
    const redirects = createPublicOAuthRedirects({ publicOrigin: () => undefined });
    expect(redirects.current()).toBeUndefined();
    redirects.close();
  });

  it('completes a reserved flow once and rejects replay with 400', async () => {
    const redirects = createPublicOAuthRedirects({ publicOrigin: () => 'https://host.example.com/' });
    const current = redirects.current();
    expect(current?.redirectUri).toBe(`https://host.example.com${PUBLIC_OAUTH_CALLBACK_PATH}`);

    await current!.reserve(VALID_STATE);
    const waiting = current!.wait(VALID_STATE);

    const first = redirects.serve(
      new Request(`https://host.example.com${PUBLIC_OAUTH_CALLBACK_PATH}?code=auth-code-1&state=${VALID_STATE}`),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('content-security-policy')).toBe("default-src 'none'");
    await expect(waiting).resolves.toEqual({ code: 'auth-code-1', state: VALID_STATE });

    const replay = redirects.serve(
      new Request(`https://host.example.com${PUBLIC_OAUTH_CALLBACK_PATH}?code=auth-code-2&state=${VALID_STATE}`),
    );
    expect(replay.status).toBe(400);
    redirects.close();
  });

  it('forwards the RFC 9207 issuer unchanged for MCP validation without reflecting it in HTML', async () => {
    const redirects = createPublicOAuthRedirects({ publicOrigin: () => 'https://host.example.com' });
    const current = redirects.current()!;
    await current.reserve(VALID_STATE);
    const waiting = current.wait(VALID_STATE);
    const iss = 'https://issuer.example.com/tenant/';
    const url = new URL(current.redirectUri);
    url.search = new URLSearchParams({ code: 'auth-code', state: VALID_STATE, iss }).toString();
    const response = redirects.serve(new Request(url));
    expect(await response.text()).not.toContain(iss);
    await expect(waiting).resolves.toEqual({ code: 'auth-code', state: VALID_STATE, iss });
    redirects.close();
  });
  it('rejects low-entropy state, duplicate reservations, cancellation, and expiry', async () => {
    vi.useFakeTimers();
    const redirects = createPublicOAuthRedirects({ publicOrigin: () => 'https://host.example.com' });
    const current = redirects.current()!;

    await expect(current.reserve('short')).rejects.toThrow(/16 to 512/u);

    await current.reserve(VALID_STATE, 1_000);
    await expect(current.reserve(VALID_STATE)).rejects.toThrow(/already reserved/u);

    const cancelledWait = current.wait(VALID_STATE, 1_000);
    current.cancel(VALID_STATE);
    await expect(cancelledWait).rejects.toThrow(/cancelled/u);

    const expiringState = 'b'.repeat(32);
    await current.reserve(expiringState, 1_000);
    const expiringWait = current.wait(expiringState, 1_000);
    vi.advanceTimersByTime(1_001);
    await expect(expiringWait).rejects.toThrow(/timed out/u);

    redirects.close();
  });
});
