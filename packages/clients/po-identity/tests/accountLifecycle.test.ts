import { generateKeyPairSync, sign } from 'node:crypto';

import type { FederationEnvelope, FederationHubEnrollment } from '@agimon-ai/po-core/native';
import { signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/node';
import { describe, expect, it, vi } from 'vitest';

import { claimPairedHub, unlinkAccountHub } from '../src/services/accountRoster';
import { createAccountTrust, type AccountKeyPort, type AccountRecord } from '../src/services/accountTrust';
import { createIssuerSelection } from '../src/services/issuerSelection';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

const issuer = 'https://identity.example';
const record: AccountRecord = {
  issuer,
  subject: 'person',
  alias: 'key',
  publicKey: 'public',
  deviceId: 'phone',
  assurance: 'hardware',
  trust: 'approved',
};
const keys: AccountKeyPort = {
  generateKey: vi.fn(),
  getPublicKey: vi.fn(),
  deleteKey: vi.fn(),
  sign: vi.fn(async () => 'signature'),
};
const storage = { read: async () => record, write: vi.fn(), remove: vi.fn() };

describe('native account lifecycle', () => {
  it('defaults to the build issuer and persists a validated origin only after signing out and resetting the old issuer', async () => {
    let saved: string | undefined;
    const order: string[] = [];
    const ports = {
      read: async () => saved,
      defaultIssuer: () => issuer,
      reset: async (old: string) => {
        order.push(`reset:${old}`);
      },
      write: async (value: string) => {
        order.push(`write:${value}`);
        saved = value;
      },
    };
    const selection = createIssuerSelection(ports);
    expect(await selection.selected()).toBe(issuer);
    await selection.select('https://self.example/');
    expect(order).toEqual([`reset:${issuer}`, 'write:https://self.example']);
    expect(await createIssuerSelection(ports).selected()).toBe('https://self.example');
    await selection.select('https://self.example');
    expect(order).toHaveLength(2);
    for (const value of [
      'http://self.example',
      'https://self.example/path',
      'https://u:p@self.example',
      'https://self.example?q=1',
    ])
      expect(() => selection.select(value)).toThrow();
    expect(order).toHaveLength(2);
  });

  it('does not activate another issuer if the old session cannot sign out', async () => {
    const write = vi.fn();
    const selection = createIssuerSelection({
      read: async () => undefined,
      write,
      defaultIssuer: () => issuer,
      reset: async () => {
        throw new Error('offline');
      },
    });
    await expect(selection.select('https://self.example')).rejects.toThrow('offline');
    expect(write).not.toHaveBeenCalled();
    expect(await selection.selected()).toBe(issuer);
  });

  it('clamps C3 to token expiry and rejects missing, expired and conservative-boundary expiry', async () => {
    const now = 1_000_000;
    const trust = createAccountTrust(keys, storage, () => now);
    const fields = {
      destinationHostId: 'hub',
      networkId: 'network',
      workspaceId: 'work',
      method: 'GET',
      canonicalTarget: '/api/workspaces',
    };
    const token = (exp: number) => `header.${btoa(JSON.stringify({ exp }))}.signature`;
    expect((await trust.request(record, token(1040), fields)).payload.expiresAt).toBe(1_040_000);
    expect((await trust.request(record, token(1100), fields)).payload.expiresAt).toBe(now + 60_000);
    for (const expired of [token(1030), token(1029), 'not-a-token'])
      await expect(trust.request(record, expired, fields)).rejects.toThrow(/expiry|expired/);
  });

  it('uses identity registry revocation proof bound to the lost device, not host-local settings', async () => {
    const trust = createAccountTrust(keys, storage);
    const proof = await trust.proof(record, 'revoke', { targetDeviceId: 'lost-phone' });
    expect(proof).toMatchObject({ deviceId: 'phone', targetDeviceId: 'lost-phone' });
    expect(keys.sign).toHaveBeenCalled();
  });

  it('claims a freshly pinned QR hub without creating a network, then links through AR and claims the network', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const device = { ...record, publicKey };
    const signing: AccountKeyPort = {
      ...keys,
      getPublicKey: async () => ({ publicKey, assurance: 'hardware' }),
      sign: async (_alias, bytes) =>
        sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    };
    const now = 1_000_000;
    const calls: { path: string; body?: object }[] = [];
    const hub = async (path: string, body?: object) => {
      calls.push({ path, body });
      if (path.endsWith('/enroll')) {
        const enrollment = (body as { enrollment: FederationEnvelope<'po/hub-enrollment/v1'> }).enrollment;
        expect(verifyEnvelope(publicKey, enrollment.tag, enrollment, now, NodeTestWebSecurityCryptoLive)).toBe(true);
        return {
          enrollment: signEnvelope(
            pair.privateKey,
            enrollment.tag,
            enrollment.payload as FederationHubEnrollment,
            NodeTestWebSecurityCryptoLive,
          ),
        };
      }
      const claim = (body as { claim: FederationEnvelope<'po/hub-claim/v1'> }).claim;
      expect(verifyEnvelope(publicKey, claim.tag, claim, now, NodeTestWebSecurityCryptoLive)).toBe(true);
      return { claimed: true };
    };
    const post = async (path: string, body: object) => {
      calls.push({ path, body });
      return path === '/api/networks/own-hub-link' ? { networkId: 'personal' } : { claimed: true };
    };
    const entry = await claimPairedHub(
      { keys: signing, now: () => now, hub, post },
      device,
      {
        hostId: 'hub',
        hostPublicKey: publicKey,
        origin: 'https://hub.example',
        // The hub's opted-in tailnet name follows the paired origin; duplicates and plain http are dropped.
        endpoints: ['https://laptop.tailnet.ts.net', 'http://laptop.local', 'https://hub.example'],
      },
      { pairingId: 'qr', pairedAt: now },
    );
    expect(entry?.payload.networkId).toBe('personal');
    expect((entry?.payload as { endpoints?: string[] } | undefined)?.endpoints).toEqual([
      'https://hub.example',
      'https://laptop.tailnet.ts.net',
    ]);
    expect(calls.map(({ path }) => path)).toEqual([
      '/api/remote/federation/enroll',
      '/api/remote/federation/claim',
      '/hubs/claim',
      '/api/networks/own-hub-link',
      '/api/networks/personal/hosts',
      '/hubs/claim',
      '/api/remote/federation/claim',
    ]);
    expect((calls[1].body as { claim: FederationEnvelope<'po/hub-claim/v1'> }).claim.payload).not.toHaveProperty(
      'networkId',
    );
    expect((calls[6].body as { claim: FederationEnvelope<'po/hub-claim/v1'> }).claim.payload.networkId).toBe(
      'personal',
    );
  });

  it('joins a team host as a teammate: the device is enrolled and nothing is claimed or registered', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const signing: AccountKeyPort = {
      ...keys,
      getPublicKey: async () => ({ publicKey, assurance: 'hardware' }),
      sign: async (_alias, bytes) =>
        sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    };
    const now = 1_000_000;
    const paths: string[] = [];
    const hub = async (path: string, body?: object) => {
      paths.push(path);
      if (path.endsWith('/enroll')) {
        const enrollment = (body as { enrollment: FederationEnvelope<'po/hub-enrollment/v1'> }).enrollment;
        return {
          enrollment: signEnvelope(
            pair.privateKey,
            enrollment.tag,
            enrollment.payload as FederationHubEnrollment,
            NodeTestWebSecurityCryptoLive,
          ),
        };
      }
      return { claimed: false, teammate: true };
    };
    const post = vi.fn(async () => ({ claimed: true }));
    const entry = await claimPairedHub(
      { keys: signing, now: () => now, hub, post },
      { ...record, publicKey },
      { hostId: 'hub', hostPublicKey: publicKey, origin: 'https://hub.example' },
      { pairingId: 'qr', pairedAt: now },
    );
    expect(entry).toBeUndefined();
    expect(paths).toEqual(['/api/remote/federation/enroll', '/api/remote/federation/claim']);
    expect(post).not.toHaveBeenCalled();
  });

  it('re-claims a removed computer at the generation it advertises, in every signed payload', async () => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
    const signing: AccountKeyPort = {
      ...keys,
      getPublicKey: async () => ({ publicKey, assurance: 'hardware' }),
      sign: async (_alias, bytes) =>
        sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url'),
    };
    const now = 1_000_000;
    const sent: { path: string; body?: Record<string, unknown> }[] = [];
    const hub = async (path: string, body?: object) => {
      sent.push({ path, body: body as Record<string, unknown> });
      if (path.endsWith('/enroll')) {
        const enrollment = (body as { enrollment: FederationEnvelope<'po/hub-enrollment/v1'> }).enrollment;
        return {
          enrollment: signEnvelope(
            pair.privateKey,
            enrollment.tag,
            enrollment.payload as FederationHubEnrollment,
            NodeTestWebSecurityCryptoLive,
          ),
        };
      }
      return { claimed: true };
    };
    const post = async (path: string, body: object) => {
      sent.push({ path, body: body as Record<string, unknown> });
      return path === '/api/networks/own-hub-link' ? { networkId: 'personal' } : { claimed: true };
    };
    const entry = await claimPairedHub(
      { keys: signing, now: () => now, hub, post },
      { ...record, publicKey },
      { hostId: 'hub', hostPublicKey: publicKey, origin: 'https://hub.example', enrollmentGeneration: 2 },
      { pairingId: 'qr', pairedAt: now },
    );
    const payloadOf = (index: number, field: string) =>
      ((sent[index].body![field] as { payload: Record<string, unknown> }).payload ?? {}) as Record<string, unknown>;
    expect(payloadOf(0, 'enrollment').enrollmentGeneration).toBe(2);
    expect(payloadOf(1, 'claim').enrollmentGeneration).toBe(2);
    expect((entry?.payload as { enrollmentGeneration?: number } | undefined)?.enrollmentGeneration).toBe(2);
  });

  it('calls only account unlink, retains local pairing and requires the hub acknowledgement', async () => {
    const request = vi.fn(async () => ({ unlinked: true }));
    await unlinkAccountHub(request);
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/remote/federation/unlink', { reason: 'owner-request' });
    await expect(unlinkAccountHub(async () => ({ error: 'refused' }))).rejects.toThrow('did not confirm');
    await expect(
      unlinkAccountHub(async () => {
        throw new Error('403');
      }),
    ).rejects.toThrow('403');
  });
});
