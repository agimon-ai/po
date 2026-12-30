import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';

import { identityProofFields } from '@agimon-ai/po-core/native';
import { FEDERATION_FRESHNESS } from '@agimon-ai/po-web-security/browser';
import { attestationBytes } from '@agimon-ai/po-web-security/browser';
import { verifyDeviceSignature, signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/node';
import { describe, expect, it, vi } from 'vitest';

import { createAccountGrants, type SavedGrant } from '../src/services/accountGrants';
import { registerHostInRoster } from '../src/services/accountRoster';
import {
  acceptDeviceApproval,
  createAccountTrust,
  hasOwnerControl,
  identityIssuer,
  issuerNamespace,
  type AccountKeyPort,
  type AccountRecord,
} from '../src/services/accountTrust';
import { NodeTestWebSecurityCryptoLive } from './support/nodeCryptoBinding';

const issuer = 'https://identity.example.com';
function fixture(now: () => number = Date.now) {
  const records = new Map<string, AccountRecord>();
  const pairs = new Map<string, { publicKey: KeyObject; privateKey: KeyObject }>();
  const keys: AccountKeyPort = {
    generateKey: vi.fn<AccountKeyPort['generateKey']>(async (alias, options) => {
      expect(options).toEqual({ requireBiometrics: true });
      if (pairs.has(alias)) throw new Error('Key exists');
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      pairs.set(alias, pair);
      return {
        publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        assurance: 'hardware',
      };
    }),
    getPublicKey: vi.fn<AccountKeyPort['getPublicKey']>(async (alias) => {
      const pair = pairs.get(alias);
      if (!pair) throw new Error('Missing key');
      return {
        publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
        assurance: 'hardware',
      };
    }),
    sign: vi.fn<AccountKeyPort['sign']>(async (alias, bytes) => {
      const pair = pairs.get(alias);
      if (!pair) throw new Error('Missing key');
      return sign('sha256', bytes, { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    }),
    deleteKey: vi.fn<AccountKeyPort['deleteKey']>(async (alias) => {
      pairs.delete(alias);
    }),
  };
  const storage = {
    read: async (issuer: string) => records.get(issuer),
    write: async (record: AccountRecord) => {
      records.set(record.issuer, JSON.parse(JSON.stringify(record)));
    },
    remove: async (issuer: string) => {
      records.delete(issuer);
    },
  };
  return { keys, records, pairs, trust: createAccountTrust(keys, storage, now) };
}

describe('issuer account device trust', () => {
  it('registers a host with its pinned software key, provisioning the personal network first', async () => {
    const { keys, trust } = fixture();
    const record = { ...(await trust.prepare(issuer, 'owner')), assurance: 'software' as const };
    vi.mocked(keys.getPublicKey).mockResolvedValue({ publicKey: record.publicKey, assurance: 'software' });
    const post = vi.fn<(path: string, body: object) => Promise<unknown>>(async () => ({ networkId: 'personal' }));
    const now = Date.now();
    const entry = await registerHostInRoster(
      { keys, post, now: () => now, pinnedDevice: async () => record.publicKey },
      record,
      { hostId: 'hub', publicKey: record.publicKey, endpoints: [], voter: true },
    );
    expect(verifyEnvelope(record.publicKey, 'po/roster/v1', entry, now, NodeTestWebSecurityCryptoLive)).toBe(true);
    expect(entry.payload).toMatchObject({ networkId: 'personal', deviceKeyId: record.deviceId });
    expect(post.mock.calls.map((call) => call[0])).toEqual([
      '/api/networks/own-hub-link',
      '/api/networks/personal/hosts',
    ]);
    expect(record.assurance).toBe('software');
  });
  it('refuses roster registration when no device is pinned at the hub', async () => {
    const { keys, trust } = fixture();
    const record = await trust.prepare(issuer, 'owner');
    const post = vi.fn();
    await expect(
      registerHostInRoster({ keys, post, now: Date.now, pinnedDevice: async () => undefined }, record, {
        hostId: 'hub',
        publicKey: record.publicKey,
        endpoints: [],
        voter: true,
      }),
    ).rejects.toThrow('Pin this device');
    expect(post).not.toHaveBeenCalled();
    expect(keys.sign).not.toHaveBeenCalled();
  });
  it('has no account private-key export path and creates one biometric key per issuer', async () => {
    const fake = fixture();
    const [a, same] = await Promise.all([
      fake.trust.prepare(issuer, 'person'),
      fake.trust.prepare(`${issuer}/`, 'person'),
    ]);
    expect(a).toEqual(same);
    expect(fake.keys.generateKey).toHaveBeenCalledTimes(1);
    expect(Object.keys(fake.keys).sort()).toEqual(['deleteKey', 'generateKey', 'getPublicKey', 'sign']);
    const other = await fake.trust.prepare('https://other.example.com', 'person');
    expect(other.alias).not.toBe(a.alias);
    expect(JSON.stringify([...fake.records.values()])).not.toMatch(/private|pkcs8/u);
    expect(Object.keys(fake.trust).sort()).toEqual([
      'approve',
      'forget',
      'grant',
      'hydrate',
      'prepare',
      'prepareKey',
      'proof',
      'remember',
      'request',
    ]);
    await expect(fake.trust.prepare(issuer, 'another-person')).rejects.toThrow('already has an account');
  });

  it('signs C3 requests binding the token, exact body, home and path with a fresh nonce', async () => {
    const fake = fixture();
    const record = { ...(await fake.trust.prepare(issuer, 'owner')), trust: 'tofu' as const };
    const fields = {
      destinationHostId: 'home',
      networkId: 'network',
      workspaceId: 'work',
      method: 'POST',
      canonicalTarget: '/api/network/workspaces/work/consents',
      body: '{"exact":true}',
    };
    const before = Date.now();
    const token = `header.${btoa(JSON.stringify({ exp: Math.floor(before / 1000) + 600 }))}.signature`;
    const envelope = await fake.trust.request(record, token, fields);
    const { createHash } = await import('node:crypto');
    expect(envelope.payload).toMatchObject({
      issuer,
      subject: 'owner',
      deviceKeyId: record.deviceId,
      tokenHash: createHash('sha256').update(token).digest('base64url'),
      bodyDigest: createHash('sha256').update(fields.body).digest('base64url'),
      destinationHostId: 'home',
      canonicalTarget: fields.canonicalTarget,
    });
    const view = new Uint8Array([1, 255, 0, 128, 2]).subarray(1, 4);
    for (const body of [view, view.slice().buffer]) {
      const binary = await fake.trust.request(record, token, { ...fields, body });
      expect(binary.payload.bodyDigest).toBe(createHash('sha256').update(view).digest('base64url'));
      expect(
        verifyEnvelope(record.publicKey, 'po/request/v1', binary, before, NodeTestWebSecurityCryptoLive),
      ).toBeDefined();
    }
    expect(envelope.payload.issuedAt).toBeGreaterThanOrEqual(before);
    expect(envelope.payload.expiresAt - envelope.payload.issuedAt).toBe(60_000);
    expect(
      verifyEnvelope(record.publicKey, 'po/request/v1', envelope, before, NodeTestWebSecurityCryptoLive),
    ).toBeDefined();
    expect((await fake.trust.request(record, token, fields)).payload.nonce).not.toBe(envelope.payload.nonce);
    await expect(fake.trust.request({ ...record, trust: 'org-admin' }, 'C1', fields)).rejects.toThrow('Approve');
  });

  it('does not replace an unavailable or invalidated enrolled key', async () => {
    const fake = fixture();
    const record = await fake.trust.prepare(issuer, 'person');
    fake.pairs.delete(record.alias);
    await expect(fake.trust.prepare(issuer, 'person')).rejects.toThrow('Missing key');
    expect(fake.keys.generateKey).toHaveBeenCalledTimes(1);
  });

  it('signs first-device proof with the native key, and never persists the one-time recovery code', async () => {
    let clock = Date.now();
    const fake = fixture(() => clock++);
    const record = await fake.trust.prepare(issuer, 'person');
    const proof = await fake.trust.proof(record, 'enroll', { enrollment: true });
    expect(proof.expiresAt - proof.issuedAt).toBe(60_000);
    const fields = [
      issuer,
      'person',
      'enroll',
      record.deviceId,
      '',
      String(proof.issuedAt),
      String(proof.expiresAt),
      proof.nonce,
      record.publicKey,
      '',
      'null',
      'assurance',
      'hardware',
    ];
    expect(
      verifyDeviceSignature(
        record.publicKey,
        'po/identity-mint/v1',
        fields,
        proof.signature,
        NodeTestWebSecurityCryptoLive,
      ),
    ).toBe(true);
    expect(attestationBytes('po/identity-mint/v1', fields)).toEqual(vi.mocked(fake.keys.sign).mock.calls[0][1]);
    await fake.trust.remember(record, { deviceId: record.deviceId, trust: 'tofu', recoveryCode: 'show-only-once' });
    expect(JSON.stringify([...fake.records.values()])).not.toContain('show-only-once');
  });

  it('accepts a real approval signature from the pinned account chain, rejects changed scope, key, time and person', async () => {
    const fake = fixture();
    const record = await fake.trust.prepare(issuer, 'person');
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pinnedApprover = {
      deviceId: 'trusted-phone',
      publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      person: { issuer, subject: 'person' },
    };
    const now = 1_000_000;
    const approval = signEnvelope(
      pair.privateKey,
      'po/device-approval/v1',
      {
        issuer,
        subject: 'person',
        newDeviceKey: record.publicKey,
        newDeviceKeyId: record.deviceId,
        approverDeviceKeyId: pinnedApprover.deviceId,
        networkId: 'network',
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      NodeTestWebSecurityCryptoLive,
    );
    const input = { record, approval, pinnedApprover, networkId: 'network', now };
    expect(await acceptDeviceApproval(input)).toBe(true);
    expect(await acceptDeviceApproval({ ...input, networkId: 'another' })).toBe(false);
    expect(await acceptDeviceApproval({ ...input, now: now + 30_001 })).toBe(false);
    expect(await acceptDeviceApproval({ ...input, record: { ...record, subject: 'another' } })).toBe(false);
    expect(
      await acceptDeviceApproval({
        ...input,
        approval: { ...approval, payload: { ...approval.payload, newDeviceKey: 'changed' } },
      }),
    ).toBe(false);
    expect(
      await acceptDeviceApproval({ ...input, pinnedApprover: { ...pinnedApprover, publicKey: record.publicKey } }),
    ).toBe(false);
  });

  it('trusted hydration retains the issuer and person, but clears revoked authority', async () => {
    const fake = fixture();
    const record = await fake.trust.prepare(issuer, 'person');
    await fake.trust.remember(record, { deviceId: record.deviceId, trust: 'approved' });
    const status = {
      orgClaims: [{ organizationId: 'network', orgIncarnation: 2, orgRoleRevision: 3, orgRevocationEpoch: 1 }],
      recoveryCodeCreatedAt: null,
      hasEnrolled: true,
      devices: [
        {
          name: null,
          model: null,
          lastActiveAt: null,
          deviceId: record.deviceId,
          publicKey: record.publicKey,
          trust: 'approved' as const,
          revoked: false,
          organizationId: null,
          assurance: 'hardware' as const,
          revocationEpoch: 8,
        },
      ],
    };
    expect(await fake.trust.hydrate(issuer, status)).toMatchObject({
      issuer,
      subject: 'person',
      trust: 'approved',
      revocationEpoch: 8,
      orgClaims: status.orgClaims,
    });
    expect(await fake.trust.hydrate(issuer, { ...status, devices: [] })).toMatchObject({
      issuer,
      subject: 'person',
      trust: undefined,
      revocationEpoch: undefined,
      orgClaims: undefined,
    });
  });

  it('keeps owner-level recovered control locked until a hub QR pin and never promotes org-admin', async () => {
    const fake = fixture();
    const record = await fake.trust.prepare(issuer, 'person');
    const recovered = await fake.trust.remember(record, { deviceId: record.deviceId, trust: 'recovered' });
    expect(hasOwnerControl(recovered, false)).toBe(false);
    expect(hasOwnerControl(recovered, true)).toBe(true);
    expect(hasOwnerControl({ ...record, trust: 'org-admin' }, true)).toBe(false);
    expect(hasOwnerControl(record, true)).toBe(false);
  });

  it('preserves software assurance on enrollment without downgrading or replacing the key', async () => {
    const fake = fixture();
    const prepared = await fake.trust.prepare(issuer, 'person');
    const record = { ...prepared, assurance: 'software' as const };
    const proof = await fake.trust.proof(record, 'enroll', { enrollment: true });
    expect(proof).toMatchObject({ publicKey: record.publicKey, assurance: 'software' });
    expect(fake.keys.generateKey).toHaveBeenCalledTimes(1);
  });

  it('preserves biometric cancellation as a failure, never a software fallback', async () => {
    const fake = fixture();
    const record = await fake.trust.prepare(issuer, 'person');
    vi.mocked(fake.keys.sign).mockRejectedValue(new Error('Biometrics cancelled'));
    await expect(fake.trust.proof(record, 'enroll')).rejects.toThrow('Biometrics cancelled');
    expect(fake.keys.generateKey).toHaveBeenCalledTimes(1);
  });

  it('isolates issuer namespaces and refuses non-origin or non-HTTPS issuers', async () => {
    expect(await issuerNamespace(issuer)).toEqual(await issuerNamespace(`${issuer}/`));
    for (const value of [
      'http://identity.example.com',
      `${issuer}/path`,
      `${issuer}?redirect=other`,
      'https://user:password@example.com',
    ])
      expect(() => identityIssuer(value)).toThrow();
  });
});

describe('native cross-host grants', () => {
  async function grants() {
    const fake = fixture();
    let record = { ...(await fake.trust.prepare(issuer, 'person')), trust: 'approved' as const, revocationEpoch: 3 };
    let now = 1_000_000;
    const saved = new Map<string, SavedGrant[]>();
    const account = vi.fn(async () => record);
    const deliver = vi.fn(async () => {});
    const service = createAccountGrants({
      storage: {
        read: async (origin) => structuredClone(saved.get(origin) ?? []),
        write: async (origin, items) => {
          saved.set(origin, structuredClone(items));
        },
      },
      account,
      sign: fake.trust.grant,
      now: () => now,
      deliver,
    });
    const scope = {
      networkId: 'network',
      workspaceId: 'workspace',
      callingHostId: 'caller',
      targetHostId: 'target',
      operations: ['calendar.create'],
      constraints: { z: 1, a: true },
    };
    return {
      fake,
      service,
      saved,
      account,
      deliver,
      scope,
      record,
      time: (value: number) => {
        now = value;
      },
      epoch: (value: number) => {
        record = { ...record, revocationEpoch: value };
      },
    };
  }

  it('delivers settings consent on save and both renewal paths, retaining one grant per host', async () => {
    const g = await grants();
    const scope = { ...g.scope, workspaceId: 'account', operations: ['settings.global.read'], constraints: {} };
    const first = (await g.service.start(issuer, 'settings.global.read', scope))!;
    expect(g.deliver).toHaveBeenLastCalledWith('settings.global.read', first);
    g.time(first.payload.expiresAt - FEDERATION_FRESHNESS.grantRenewalWindow);
    const renewed = await g.service.onAppOpen(issuer);
    expect(g.deliver).toHaveBeenLastCalledWith('settings.global.read', renewed[0]);
    const explicit = await g.service.renew(issuer, first.payload.grantId);
    expect(g.deliver).toHaveBeenLastCalledWith('settings.global.read', explicit);
    await g.service.start(issuer, 'settings.global.read', scope);
    expect(g.saved.get(issuer)).toHaveLength(1);
    // The settings a host's own sign-in server keeps need a grant naming it both ways, kept beside the first.
    const hosted = { ...scope, networkId: 'team', targetHostId: 'caller' };
    expect((await g.service.start(issuer, 'settings.global.read', hosted))?.payload.targetHostId).toBe('caller');
    expect(g.saved.get(issuer)).toHaveLength(2);
  });

  it('does not ask the account or sign a grant for same-host sessions or jobs', async () => {
    const g = await grants();
    for (const start of [g.service.onSessionStart, g.service.onJobCreated])
      expect(await start(issuer, 'work', { ...g.scope, targetHostId: 'caller' })).toBeUndefined();
    expect(g.account).not.toHaveBeenCalled();
    expect(g.fake.keys.sign).not.toHaveBeenCalled();
    expect(g.saved.size).toBe(0);
  });

  it('signs C5 with the account device key and current epoch, storing under its issuer', async () => {
    const g = await grants();
    const signed = (await g.service.onSessionStart(issuer, 'session', g.scope))!;
    expect(signed.payload).toMatchObject({
      issuer,
      subject: 'person',
      deviceKeyId: g.record.deviceId,
      revocationEpoch: 3,
      redelegable: false,
      issuedAt: 1_000_000,
      expiresAt: 1_000_000 + FEDERATION_FRESHNESS.grant,
    });
    expect(signed.payload.operations).toEqual(
      expect.arrayContaining([
        'vault.member.list',
        'vault.member.get',
        'vault.member.put',
        'vault.member.delete',
        'vault.member.lease',
      ]),
    );
    expect(verifyEnvelope(g.record.publicKey, 'po/grant/v1', signed, 1_000_000, NodeTestWebSecurityCryptoLive)).toBe(
      true,
    );
    expect(g.saved.get(issuer)?.[0].envelope).toEqual(signed);
    expect(g.saved.get('https://another.example')).toBeUndefined();
    const job = (await g.service.onJobCreated(issuer, 'job', g.scope))!;
    expect(job.payload.grantId).not.toBe(signed.payload.grantId);
    await expect(g.fake.trust.grant({ ...g.record, revocationEpoch: undefined }, signed.payload)).rejects.toThrow(
      'trust',
    );
  });

  it.each(['orgIncarnation', 'orgRoleRevision', 'orgRevocationEpoch'] as const)(
    'binds %s to the signature and requires renewed consent on change',
    async (key) => {
      const g = await grants();
      const current = { organizationId: 'network', orgIncarnation: 1, orgRoleRevision: 1, orgRevocationEpoch: 0 };
      g.record.orgClaims = [{ ...current, organizationId: 'other', orgIncarnation: 2 }, current];
      const first = (await g.service.start(issuer, 'work', g.scope))!;
      expect(first.payload[key]).toBe(current[key]);
      expect(
        verifyEnvelope(
          g.record.publicKey,
          'po/grant/v1',
          { ...first, payload: { ...first.payload, [key]: 3 } },
          first.payload.issuedAt,
          NodeTestWebSecurityCryptoLive,
        ),
      ).toBe(false);
      g.time(first.payload.expiresAt - 1);
      current[key] = 3;
      expect(await g.service.onAppOpen(issuer)).toEqual([]);
      await expect(g.fake.trust.grant(g.record, first.payload)).rejects.toThrow();
      expect((await g.service.renew(issuer, first.payload.grantId)).payload[key]).toBe(3);
      g.record.orgClaims = [];
      await expect(g.service.start(issuer, 'another', g.scope)).rejects.toThrow();
    },
  );
  it('renews on open only inside the seven-day window, not expired or epoch-invalid consent', async () => {
    const g = await grants();
    const initial = (await g.service.onJobCreated(issuer, 'job', g.scope))!;
    const due = initial.payload.expiresAt - FEDERATION_FRESHNESS.grantRenewalWindow;
    g.time(due - 1);
    expect(await g.service.onAppOpen(issuer)).toEqual([]);
    expect(g.account).toHaveBeenCalledTimes(1);
    g.time(due);
    const [renewed] = await g.service.onAppOpen(issuer);
    expect(renewed.payload).toMatchObject({
      grantId: initial.payload.grantId,
      issuedAt: due,
      expiresAt: due + FEDERATION_FRESHNESS.grant,
    });
    g.time(renewed.payload.expiresAt);
    expect(await g.service.onAppOpen(issuer)).toEqual([]);
    g.time(renewed.payload.expiresAt - 1);
    g.epoch(4);
    expect(await g.service.onAppOpen(issuer)).toEqual([]);
    const explicit = await g.service.renew(issuer, initial.payload.grantId);
    expect(explicit.payload.revocationEpoch).toBe(4);
    expect(
      verifyEnvelope(
        g.record.publicKey,
        'po/grant/v1',
        explicit,
        explicit.payload.issuedAt,
        NodeTestWebSecurityCryptoLive,
      ),
    ).toBe(true);
  });

  it('matches a paused/refused notice only to its saved work and reporting host', async () => {
    const g = await grants();
    const envelope = (await g.service.onJobCreated(issuer, 'job', g.scope))!;
    const event = {
      type: 'po/federation/work-paused' as const,
      workId: 'job',
      grantId: envelope.payload.grantId,
      reason: 'refresh-refused' as const,
    };
    expect(await g.service.notice(issuer, event, 'caller')).toEqual({ workId: 'job', envelope });
    expect(await g.service.notice(issuer, event, 'impostor')).toBeUndefined();
    expect(await g.service.notice(issuer, { ...event, workId: 'other' }, 'caller')).toBeUndefined();
    expect(await g.service.notice('https://another.example', event, 'caller')).toBeUndefined();
  });
});

it('signs editable name and model with an injected proof clock', async () => {
  const fake = fixture(() => 1234);
  const record = await fake.trust.prepare(issuer, 'person');
  const proof = await fake.trust.proof(record, 'approval-request', {
    enrollment: true,
    name: 'Alex phone',
    model: 'iPhone',
  });
  expect(proof).toMatchObject({ issuedAt: 1234, expiresAt: 61234, name: 'Alex phone', model: 'iPhone' });
  expect(
    verifyDeviceSignature(
      record.publicKey,
      'po/identity-mint/v1',
      identityProofFields(issuer, 'person', 'approval-request', proof),
      proof.signature,
      NodeTestWebSecurityCryptoLive,
    ),
  ).toBe(true);
  expect(
    verifyDeviceSignature(
      record.publicKey,
      'po/identity-mint/v1',
      identityProofFields(issuer, 'person', 'approval-request', { ...proof, name: 'Changed phone' }),
      proof.signature,
      NodeTestWebSecurityCryptoLive,
    ),
  ).toBe(false);
});
