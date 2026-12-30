import { describe, expect, it, vi } from 'vitest';

import { createFederationIssuerHttp } from '../../../src/services/federationIssuerHttp';
import type { FederationFeedState, FederationIssuerHttpPorts } from '../../../src/services/federationIssuerHttp/type';

const issuer = 'https://identity.example';
function fixture() {
  let state: FederationFeedState = { cursor: 0, records: [] };
  let now = 1000;
  const calls: string[] = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    calls.push(url);
    if (url.endsWith('/jwks')) return Response.json({ keys: [] });
    if (url.endsWith('/device-key')) {
      const { proof } = JSON.parse(init!.body as string) as { proof: { payload: { keyId: string } } };
      return Response.json({
        issuer,
        subject: 'person',
        keyId: proof.payload.keyId,
        publicKey: 'pinned-public-key',
        revoked: false,
        revocationEpoch: 2,
        trust: 'approved',
        organizationId: null,
      });
    }
    return Response.json(
      url.endsWith('after=0')
        ? [
            { sequence: 1, subject: 'other', deviceId: 'device', createdAt: 900, epoch: null },
            { sequence: 2, subject: 'person', deviceId: null, createdAt: 950, epoch: 2 },
            { sequence: 3, subject: 'person', deviceId: 'lost', createdAt: 960, epoch: null },
          ]
        : [],
    );
  });
  const ports: FederationIssuerHttpPorts = {
    fetch: fetcher as typeof fetch,
    now: () => now,
    issuer: async (name) => (name === issuer ? { issuer, jwks: { keys: [] } } : undefined),
    feed: async () => structuredClone(state),
    saveFeed: async (_issuer, value) => {
      state = value;
    },
    deviceKeyProof: async (_issuer, keyId) => ({
      tag: 'po/host-request/v1',
      signature: 'host-signature',
      payload: { issuer, keyId, hostId: 'hub', issuedAt: now, expiresAt: now + 60_000, nonce: 'fresh' },
    }),
  };
  return {
    ports,
    calls,
    fetcher,
    setNow: (value: number) => {
      now = value;
    },
    state: () => state,
    http: () => createFederationIssuerHttp(ports),
  };
}
const authority = { devicePublicKey: 'pinned', deviceRevoked: false, revocationEpoch: 0 };
const person = { issuer, subject: 'person' };

describe('pinned issuer HTTP transport', () => {
  it('refuses unpinned origins without contacting them', async () => {
    const f = fixture();
    await expect(f.http().fetchJwks('https://evil.example')).rejects.toThrow('Unpinned');
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it('requests fixed same-origin routes with redirects refused', async () => {
    const f = fixture();
    expect(await f.http().fetchJwks(issuer)).toEqual({ keys: [] });
    expect(f.fetcher).toHaveBeenCalledWith(
      `${issuer}/api/auth/jwks`,
      expect.objectContaining({
        redirect: 'manual',
        credentials: 'omit',
        headers: { accept: 'application/json', origin: issuer },
      }),
    );
    f.ports.fetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/jwks' } });
    await expect(f.http().fetchJwks(issuer)).rejects.toThrow('refused');
  });
  it('restores the durable cursor, overlays person epoch/device revocations and isolates subjects', async () => {
    const f = fixture();
    expect(await f.http().checkAuthority(person, 'device', authority)).toEqual({ ...authority, revocationEpoch: 2 });
    expect(await f.http().checkAuthority(person, 'lost', authority)).toEqual({
      ...authority,
      revocationEpoch: 2,
      deviceRevoked: true,
    });
    expect(f.calls).toEqual([`${issuer}/api/auth/revocations?after=0`, `${issuer}/api/auth/revocations?after=3`]);
    expect(f.state().cursor).toBe(3);
  });
  it('fails closed on missing initial feed and feed older than token lifetime', async () => {
    const f = fixture();
    f.ports.fetch = async () => {
      throw new Error('offline');
    };
    await expect(f.http().checkAuthority(person, 'key', authority)).rejects.toThrow('offline');
    const g = fixture();
    await g.http().checkAuthority(person, 'key', authority);
    g.ports.fetch = async () => {
      throw new Error('offline');
    };
    g.setNow(601_000);
    expect((await g.http().checkAuthority(person, 'key', authority)).revocationEpoch).toBe(2);
    g.setNow(601_001);
    await expect(g.http().checkAuthority(person, 'key', authority)).rejects.toThrow('offline');
  });
  it('does not advance a cursor on malformed or out-of-order records', async () => {
    const f = fixture();
    f.ports.fetch = async () => Response.json([{ sequence: -1, subject: 'person', epoch: 1 }]);
    await expect(f.http().checkAuthority(person, 'key', authority)).rejects.toThrow('Invalid revocation');
    expect(f.state().cursor).toBe(0);
  });
  it('makes a host-authenticated key lookup and rejects wrong subject bindings', async () => {
    const f = fixture();
    expect(await f.http().lookupDevice(person, 'device')).toEqual({
      devicePublicKey: 'pinned-public-key',
      deviceRevoked: false,
      revocationEpoch: 2,
      trust: 'approved',
      organizationId: null,
    });
    expect(f.fetcher).toHaveBeenCalledWith(
      `${issuer}/api/auth/device-key`,
      expect.objectContaining({
        method: 'POST',
        redirect: 'manual',
        credentials: 'omit',
        headers: { accept: 'application/json', origin: issuer, 'content-type': 'application/json' },
        body: JSON.stringify({ proof: await f.ports.deviceKeyProof!(issuer, 'device') }),
      }),
    );
    await expect(f.http().lookupDevice({ ...person, subject: 'other' }, 'device')).rejects.toThrow(
      'Invalid device authority',
    );
    f.ports.deviceKeyProof = undefined;
    await expect(f.http().lookupDevice(person, 'device')).rejects.toThrow('Enrolled host proof');
  });
});
