import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import {
  identityProofFields,
  type FederationRoster,
  type FederationRosterHost,
  type FederationRosterChange,
  type IdentityProof,
} from '@agimon-ai/po-core';
import { createNodePlatform, NodeWebSecurityCryptoLive, openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { applyRoster as rawApplyRoster, initialRosterState } from '@agimon-ai/po-mesh';
import type { FederationTag, FederationValidity, SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  signEnvelope as rawSignEnvelope,
  verifyEnvelope as rawVerifyEnvelope,
} from '@agimon-ai/po-web-security/deviceProof';

const signEnvelope = <T extends FederationValidity, Tag extends FederationTag>(
  k: Parameters<typeof rawSignEnvelope<T, Tag>>[0],
  tag: Tag,
  value: T,
) => rawSignEnvelope(k, tag, value, NodeWebSecurityCryptoLive);
const verifyEnvelope = <T extends FederationValidity>(
  spki: string,
  expectedTag: FederationTag,
  envelope: SignedFederationEnvelope<T>,
  timestamp: number,
) => rawVerifyEnvelope(spki, expectedTag, envelope, timestamp, NodeWebSecurityCryptoLive);
const applyRoster = (
  state: Parameters<typeof rawApplyRoster>[0],
  envelope: Parameters<typeof rawApplyRoster>[1],
  trust: Parameters<typeof rawApplyRoster>[2],
  timestamp: number,
) => rawApplyRoster(state, envelope, trust, timestamp, NodeWebSecurityCryptoLive);
import { symmetricEncrypt } from 'better-auth/crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createIdentityHome,
  unsendboxEmailSender,
  type IdentityWorkspaceAllocation,
  type IdentityHomeConfig,
  type IdentityHomePorts,
} from '../src/exports';
import { readOrCreateFile } from '../src/services/identityConfiguration/sync';
import { deviceTrustAcceptance, deviceKeyAcceptance } from './deviceTrustAcceptance';

const { path } = createNodePlatform();
const issuer = 'http://localhost:3000';
const homes: Awaited<ReturnType<typeof createIdentityHome>>[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});

const temporaryDirectories: string[] = [];
afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) await rm(directory, { recursive: true, force: true });
});

it('publishes one private key across competing starts and removes temporary files', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-identity-key-'));
  temporaryDirectories.push(directory);
  const fs = createNodePlatform().env(directory);
  const file = path.join(directory, 'key');
  const candidates = ['first', 'second', 'third'];
  const keys = await Promise.all(candidates.map((key) => readOrCreateFile(fs, file, () => key)));
  const installed = await readFile(file, 'utf8');
  expect(candidates).toContain(installed);
  expect(keys).toEqual(candidates.map(() => installed));
  expect(await readdir(directory)).toEqual(['key']);
  if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
  const create = vi.fn(() => 'replacement');
  expect(await readOrCreateFile(fs, file, create)).toBe(installed);
  expect(create).not.toHaveBeenCalled();
});
async function setup(
  persistent = false,
  clockStepMs = 0,
  revokeSessionAccess?: (sessionObjectId: string) => Promise<void>,
  configuredIssuer = issuer,
) {
  let code = '';
  let time = Date.now();
  const purge = vi.fn(async (org: string) => ({ status: 'complete' as const, receipt: org }));
  const purgeAccount = vi.fn<NonNullable<IdentityHomePorts['purgeAccount']>>(async ({ subject }) => ({
    status: 'complete',
    receipt: subject,
  }));
  const revoke = vi.fn(async (_ciphertext: string) => {});
  const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const hostKey = host.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const messages: { to: string; subject: string; text: string }[] = [];
  const notify = vi.fn(
    async (_notice: { issuer: string; subject: string; deviceId: string; recoveryId: string; dueAt: number }) => {},
  );
  const schedule = vi.fn(async (_dueAt: number | undefined) => {});
  const directory = persistent ? await mkdtemp(path.join(tmpdir(), 'po-identity-trust-')) : undefined;
  if (directory) temporaryDirectories.push(directory);
  const config = {
    issuer: configuredIssuer,
    jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
    filename: directory ? path.join(directory, 'identity.sqlite') : ':memory:',
  };
  const ports = {
    sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
    crypto: NodeWebSecurityCryptoLive,
    email: {
      async send(message: { to: string; subject: string; text: string }) {
        code = /\b\d{6}\b/.exec(message.text)?.[0] ?? message.text;
        messages.push(message);
      },
    },
    now: () => {
      const sampled = time;
      time += clockStepMs;
      return sampled;
    },
    revokeSessionAccess,
    notifyTrustedDevice: notify,
    scheduleRecovery: schedule,
    callingHostKey: async () => hostKey,
    purgePersonalOrg: purge,
    purgeAccount,
    revokeAppleToken: revoke,
  };
  let home = await createIdentityHome(config, ports);
  homes.push(home);
  let cookie = '';
  const request = (path: string, body?: unknown) =>
    home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const sent = await request('email-otp/send-verification-otp', { email: 'person@example.com', type: 'sign-in' });
  expect(sent.status, await sent.text()).toBe(200);
  expect(code).toMatch(/^\d{6}$/);
  const response = await request('sign-in/email-otp', { email: 'person@example.com', otp: code, name: 'Person' });
  const signedIn = (await response.json()) as { user: { id: string } };
  expect(response.status, JSON.stringify(signedIn)).toBe(200);
  cookie = response.headers.get('set-cookie')!.split(';')[0];
  const subject = signedIn.user.id;
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const proof = (action: string, overrides: Partial<IdentityProof> = {}, signer = keys): IdentityProof => {
    const payload = {
      deviceId: 'first-device',
      org: '',
      issuedAt: time,
      expiresAt: time + 60_000,
      nonce: crypto.randomUUID(),
      signature: '',
      ...overrides,
    };
    payload.signature = sign(
      'sha256',
      attestationBytes('po/identity-mint/v1', identityProofFields(issuer, subject, action, payload)),
      { key: signer.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    return payload;
  };
  return {
    jwtKeyWrap: config.jwtKeyWrap,
    get home() {
      return home;
    },
    request,
    get cookie() {
      return cookie;
    },
    networkRequest(path: string, body?: unknown, headers: Record<string, string> = {}) {
      return home.fetch(
        new Request(`${issuer}${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { cookie, 'content-type': 'application/json', ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    },
    messages,
    notify,
    schedule,
    async restart(materializeWorkspace?: (allocation: IdentityWorkspaceAllocation) => Promise<void>) {
      await home.close();
      homes.splice(homes.indexOf(home), 1);
      home = await createIdentityHome(config, { ...ports, materializeWorkspace });
      homes.push(home);
    },
    newDevice(id: string) {
      const next = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const nextKey = next.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
      return {
        keys: next,
        publicKey: nextKey,
        proof: (action: string, overrides: Partial<IdentityProof> = {}) =>
          proof(action, { deviceId: id, publicKey: nextKey, ...overrides }, next),
      };
    },
    subject,
    proof,
    publicKey,
    keys,
    host,
    hostKey,
    purge,
    purgeAccount,
    revoke,
    time: () => time,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

it('cloud provisioning refuses absent accounts, future triggers and cross-org access before mutation', async () => {
  const { home, subject } = await setup();
  await expect(home.ensurePersonalOrg('missing', 'cloud-workspace')).rejects.toThrow('Account required');
  await expect(home.ensurePersonalOrg(subject, 'own-hub-link')).rejects.toThrow('Unsupported');
  expect(await home.listProvisioningOutbox()).toEqual([]);
  expect(await home.database.get('SELECT count(*) AS n FROM identity_personal_org')).toEqual({ n: 0 });
  const allocation = await home.ensurePersonalOrg(subject, 'cloud-workspace');
  await home.database.run(
    'INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)',
    'foreign',
    'Foreign',
    'foreign',
    Date.now(),
  );
  await expect(home.allocateWorkspace(subject, 'foreign')).rejects.toThrow('Membership required');
  await expect(home.listOrgWorkspaces(subject, 'foreign')).rejects.toThrow('Membership required');
  await expect(home.isWorkspaceAllocatedToOrg(subject, 'foreign', 'unallocated')).rejects.toThrow(
    'Membership required',
  );
  expect(await home.listOrgWorkspaces(subject, allocation.orgId)).toEqual([allocation]);
  expect(await home.isWorkspaceAllocatedToOrg(subject, allocation.orgId, 'unallocated')).toBe(false);
  expect(await home.isWorkspaceAllocatedToOrg(subject, allocation.orgId, allocation.workspaceId)).toBe(true);
});

it('concurrent first cloud requests commit one org, marker, owner, allocation and outbox item', async () => {
  const { home, subject } = await setup();
  const allocations = await Promise.all(
    Array.from({ length: 12 }, () => home.ensurePersonalOrg(subject, 'cloud-workspace')),
  );
  expect(allocations.every((allocation) => JSON.stringify(allocation) === JSON.stringify(allocations[0]))).toBe(true);
  for (const table of [
    'organization',
    'member',
    'first_workspace',
    'identity_personal_org',
    'identity_workspace',
    'identity_outbox',
  ])
    expect(await home.database.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 1 });
  expect(await home.orgRole(subject, allocations[0].orgId)).toBe('owner');
  expect(await home.listOrgWorkspaces(subject, allocations[0].orgId)).toEqual([allocations[0]]);
  const next = await home.allocateWorkspace(subject, allocations[0].orgId);
  expect(next.workspaceId).not.toBe(allocations[0].workspaceId);
  expect(await home.listOrgWorkspaces(subject, allocations[0].orgId)).toHaveLength(2);
});

it('slug collisions retry inside the provisioning transaction', async () => {
  const { home, subject } = await setup();
  const collision = crypto.randomUUID();
  await home.database.run(
    'INSERT INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)',
    'collision',
    'Existing',
    `personal-${collision}`,
    Date.now(),
  );
  const uuid = vi.spyOn(crypto, 'randomUUID').mockReturnValueOnce(collision);
  try {
    const result = await home.ensurePersonalOrg(subject, 'cloud-workspace');
    expect(result.orgId).not.toBe('collision');
    expect(await home.database.get('SELECT count(*) AS n FROM identity_personal_org')).toEqual({ n: 1 });
    expect(await home.database.get('SELECT count(*) AS n FROM organization')).toEqual({ n: 2 });
  } finally {
    uuid.mockRestore();
  }
});

it('a fresh store drains committed materialization after a crash and ack is idempotent', async () => {
  const s = await setup(true);
  const allocation = await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace');
  const [job] = await s.home.listProvisioningOutbox();
  expect(job).toMatchObject({ kind: 'materialize-workspace', payload: allocation });
  // The generic drain must not misroute materialization to the purge consumer.
  expect((await s.home.drainOutbox()).pending).toBe(1);
  expect(s.purge).not.toHaveBeenCalled();
  const objects = new Map<string, typeof allocation>();
  let attempts = 0;
  await s.restart(async (pending) => {
    objects.set(pending.workspaceId, pending);
    if (++attempts === 1) throw new Error('Crash after materialization before ack');
  });
  expect(await s.home.listProvisioningOutbox()).toEqual([job]);
  s.advance(60000);
  expect(await s.home.drainOutbox()).toEqual({ pending: 1, failed: [job.id] });
  expect(await s.home.drainOutbox()).toEqual({ pending: 1, failed: [] });
  s.advance(1000);
  expect(await s.home.drainOutbox()).toEqual({ pending: 0, failed: [] });
  expect([...objects.values()]).toEqual([allocation]);
  expect(attempts).toBe(2);
  await s.home.ackProvisioningOutbox(job.id);
  await s.home.ackProvisioningOutbox(job.id);
  expect(await s.home.listProvisioningOutbox()).toEqual([]);
  expect(await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace')).toEqual(allocation);
});

it('provisioning rolls back all identity writes when outbox insertion fails', async () => {
  const { home, subject } = await setup();
  await home.database.exec(
    "CREATE TRIGGER fail_provisioning BEFORE INSERT ON identity_outbox BEGIN SELECT RAISE(ABORT, 'simulated disk failure'); END",
  );
  await expect(home.ensurePersonalOrg(subject, 'cloud-workspace')).rejects.toThrow('simulated disk failure');
  for (const table of [
    'organization',
    'member',
    'first_workspace',
    'identity_personal_org',
    'identity_workspace',
    'identity_outbox',
  ])
    expect(await home.database.get(`SELECT count(*) AS n FROM ${table}`)).toEqual({ n: 0 });
  await home.database.exec('DROP TRIGGER fail_provisioning');
  expect(await home.ensurePersonalOrg(subject, 'cloud-workspace')).toHaveProperty('workspaceId');
});

it('live federation authority fails closed and observes membership, device scope and revocation', async () => {
  const s = await setup();
  const { orgId } = await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace');
  const input = { issuer, subject: s.subject, org: orgId, deviceKeyId: 'first-device' };
  expect(await s.home.federationAuthority(input)).toMatchObject({ trust: 'unknown', deviceRevoked: true });
  expect((await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))).status).toBe(200);
  expect(await s.home.federationAuthority(input)).toEqual({
    trust: 'approved',
    deviceRevoked: false,
    revocationEpoch: 0,
    orgIncarnation: 1,
    orgRoleRevision: 1,
    orgRevocationEpoch: 0,
    devicePublicKey: s.publicKey,
  });
  for (const override of [
    { issuer: 'https://other.example' },
    { subject: 'other' },
    { org: 'other' },
    { deviceKeyId: 'other' },
  ])
    expect(await s.home.federationAuthority({ ...input, ...override })).toMatchObject({
      trust: 'unknown',
      deviceRevoked: true,
    });
  await s.home.database.run('UPDATE identity_device SET organizationId = ? WHERE id = ?', 'other', input.deviceKeyId);
  expect(await s.home.federationAuthority(input)).toMatchObject({ trust: 'unknown' });
  await s.home.database.run(
    'UPDATE identity_device SET organizationId = NULL, revoked = 1 WHERE id = ?',
    input.deviceKeyId,
  );
  expect(await s.home.federationAuthority(input)).toMatchObject({ trust: 'unknown', deviceRevoked: true });
  await s.home.database.run('UPDATE identity_device SET revoked = 0 WHERE id = ?', input.deviceKeyId);
  await s.home.database.run('INSERT INTO identity_epoch VALUES (?, ?)', s.subject, 2);
  expect(await s.home.federationAuthority(input)).toMatchObject({ trust: 'approved', revocationEpoch: 2 });
  await s.home.database.run('DELETE FROM member WHERE userId = ?', s.subject);
  expect(await s.home.federationAuthority(input)).toMatchObject({ trust: 'unknown' });
});

// Reconstruct the pre-v17 tables before replaying the older registry fixtures.
const removeV18 = `
 DROP TRIGGER identity_genesis_new_org;
 DROP TABLE identity_genesis_pending;
 DROP TABLE identity_roster_genesis;
`;
const removeV17 = `
 ${removeV18}
 DROP TRIGGER identity_workspace_remove_intent;
 DROP TABLE identity_workspace_creation_intents;
 DROP INDEX identity_outbox_fresh;
 DROP INDEX identity_outbox_retry;
 DROP INDEX identity_outbox_kind_retry;
 DROP INDEX identity_outbox_due;
 DROP INDEX identity_hub_subject;
 ALTER TABLE identity_outbox DROP COLUMN next_attempt_at;
 ALTER TABLE identity_outbox DROP COLUMN last_error;
`;

it('upgrading a full v2 database preserves its legacy personal-org marker', async () => {
  const s = await setup(true);
  const orgId = await s.home.personalOrg(s.subject);
  // Reconstruct the pre-phase-3/4 schema, retaining real Better Auth tables and rows.
  await s.home.database.exec(`
    ${removeV17}
    DROP TRIGGER identity_roster_member_insert;
    DROP TRIGGER identity_roster_member_update;
    DROP TRIGGER identity_roster_member_delete;
    DROP TRIGGER identity_roster_member_remove;
    DROP TABLE identity_roster_key;
    DROP TABLE identity_roster_epoch;
    DROP TABLE identity_roster_host;
    DROP TABLE identity_roster_change;
    DROP TABLE identity_roster_nonce;
    DROP TRIGGER identity_membership_DELETE;
    DROP TRIGGER identity_membership_UPDATE;
    DROP TRIGGER identity_membership_insert;
    DROP TABLE identity_org_membership_state;
    DROP TRIGGER identity_grant_member_remove;
    DROP TABLE identity_deleted_org;
    ALTER TABLE identity_outbox DROP COLUMN created_at;
    ALTER TABLE identity_outbox DROP COLUMN due_at;
    ALTER TABLE identity_outbox DROP COLUMN attempts;
    DROP TABLE identity_personal_org;
    DROP TABLE identity_workspace;
    DROP TABLE identity_host_nonce;
    DROP TABLE identity_hub_network;
    DROP TABLE identity_hub_removal;
    ALTER TABLE identity_hub DROP COLUMN enrollmentGeneration;
    ALTER TABLE identity_hub DROP COLUMN revoked;
    ALTER TABLE identity_hub DROP COLUMN deviceKeyId;
    DROP TRIGGER identity_epoch_monotonic;
    ALTER TABLE identity_device DROP COLUMN name;
    ALTER TABLE identity_device DROP COLUMN model;
    ALTER TABLE identity_device DROP COLUMN lastActiveAt;
    ALTER TABLE identity_recovery_code DROP COLUMN createdAt;
    ALTER TABLE identity_approval DROP COLUMN name;
    ALTER TABLE identity_approval DROP COLUMN model;
    ALTER TABLE identity_approval DROP COLUMN requestedAt;
    ALTER TABLE identity_approval DROP COLUMN rejected;
    UPDATE identity_registry_migrations SET version = 2;
  `);
  await s.restart();
  const allocation = await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace');
  expect(allocation.orgId).toBe(orgId);
  expect(await s.home.memberAuthState(s.subject, orgId)).toMatchObject({
    incarnation: 1,
    roleRevision: 1,
    orgRevocationEpoch: 0,
  });
  expect(await s.home.personalOrg(s.subject)).toBe(orgId);
  expect(
    await s.home.database.get('SELECT issuer, subject, organizationId, workspaceId FROM identity_personal_org'),
  ).toEqual({ issuer, subject: s.subject, organizationId: orgId, workspaceId: allocation.workspaceId });
  expect(await s.home.database.get('SELECT count(*) AS n FROM organization')).toEqual({ n: 1 });
  expect(await s.home.database.get('SELECT count(*) AS n FROM member')).toEqual({ n: 1 });
});

it('the authenticated personal-org cloud trigger bootstraps the first allocation', async () => {
  const s = await setup();
  const response = await s.request('personal-org', { trigger: 'cloud-workspace' });
  expect(response.status).toBe(200);
  const allocation = (await response.json()) as { organizationId: string; orgId: string; workspaceId: string };
  expect(allocation.organizationId).toBe(allocation.orgId);
  expect(await s.home.listOrgWorkspaces(s.subject, allocation.orgId)).toEqual([
    { orgId: allocation.orgId, workspaceId: allocation.workspaceId },
  ]);
  expect((await s.request('personal-org', { trigger: 'own-hub-link' })).status).toBe(400);
});

it('email-code signup creates no org; lazy personal org is atomic under concurrency', async () => {
  const { home, subject } = await setup();
  expect(await home.database.get('SELECT id FROM organization')).toBeUndefined();
  const ids = await Promise.all([home.personalOrg(subject), home.personalOrg(subject)]);
  expect(ids[0]).toBe(ids[1]);
  expect(await home.database.get('SELECT count(*) AS n FROM organization')).toEqual({ n: 1 });
  expect(await home.database.get('SELECT count(*) AS n FROM member')).toEqual({ n: 1 });
});

it('requires an enrolled fresh device signature, refuses replay and binds C1 to JWKS and the device', async () => {
  const { home, request, subject, proof, publicKey, advance } = await setup();
  const org = await home.personalOrg(subject);
  expect((await request('identity-token', { deviceId: 'first-device', org })).status).toBe(401);
  expect((await request('devices/enroll', proof('enroll', { publicKey }))).status).toBe(200);
  expect((await request('devices/enroll', proof('enroll', { publicKey, deviceId: 'second' }))).status).toBe(403);
  expect((await request('identity-token', { ...proof('mint', { org }), signature: '' })).status).toBe(401);
  const stale = proof('mint', { org });
  advance(30_001);
  expect((await request('identity-token', stale)).status).toBe(401);
  advance(30_000);
  expect((await request('identity-token', stale)).status).toBe(401);
  expect(
    (
      await request(
        'identity-token',
        proof('mint', { org, issuedAt: Date.now() + 1000_000, expiresAt: Date.now() + 1060_000 }),
      )
    ).status,
  ).toBe(401);
  const fresh = proof('mint', { org });
  const minted = await request('identity-token', fresh);
  expect(minted.status, await minted.clone().text()).toBe(200);
  const { token } = (await minted.json()) as { token: string };
  const jwks = await (await request('jwks')).json();
  const { payload } = await jwtVerify(token, createLocalJWKSet(jwks as Parameters<typeof createLocalJWKSet>[0]), {
    issuer,
    audience: org,
    currentDate: new Date(fresh.issuedAt),
  });
  expect(payload).toMatchObject({ sub: subject, aud: org, org, org_role: 'owner', cnf: { jkt: expect.any(String) } });
  expect(Number(payload.exp) - Number(payload.iat)).toBe(600);
  expect((await request('identity-token', fresh)).status).toBe(401);
  expect((await request('token')).status).toBe(401);
});

it('C2 verifies device consent and clamps the delegated lifetime to the grant', async () => {
  const { home, request, subject, proof, publicKey, keys, host, time } = await setup();
  const org = await home.personalOrg(subject);
  await request('devices/enroll', proof('enroll', { publicKey }));
  const issuedAt = time();
  const grant = signEnvelope(keys.privateKey, 'po/grant/v1', {
    issuer,
    subject,
    deviceKeyId: 'first-device',
    grantId: 'consent',
    networkId: org,
    workspaceId: 'ws',
    callingHostId: 'host',
    targetHostId: 'target',
    operations: ['calendar.list'],
    constraints: {},
    notBefore: issuedAt,
    issuedAt,
    expiresAt: issuedAt + 90_000,
    redelegable: false as const,
  });
  const delegated = proof('delegate', { org, grant });
  delegated.signature = sign(
    'sha256',
    attestationBytes('po/identity-mint/v1', identityProofFields(issuer, subject, 'delegate', delegated)),
    { key: host.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  const response = await home.fetch(
    new Request(`${issuer}/api/auth/delegated-token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(delegated),
    }),
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { token } = (await response.json()) as { token: string };
  const { payload } = await jwtVerify(
    token,
    createLocalJWKSet((await (await request('jwks')).json()) as Parameters<typeof createLocalJWKSet>[0]),
    { issuer, audience: org },
  );
  expect(payload).toMatchObject({
    grant: 'consent',
    act: { hostId: 'host' },
    exp: Math.floor(grant.payload.expiresAt / 1000),
  });
  expect((await request('delegated-token', proof('delegate', { org, grant }))).status).toBe(401);
  await request('devices/revoke', proof('revoke', { targetDeviceId: 'first-device' }));
  expect((await request('delegated-token', delegated)).status).toBe(401);
});

it('deletion refuses a sole company owner; otherwise persists Apple revocation and personal-org purge', async () => {
  const { home, request, subject, proof, publicKey, purge, revoke } = await setup();
  const { orgId: org } = await home.ensurePersonalOrg(subject, 'cloud-workspace');
  expect(await home.listProvisioningOutbox()).toHaveLength(1);
  await request('devices/enroll', proof('enroll', { publicKey }));
  await home.database.run(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES ('company', 'Company', 'company', ?)",
    Date.now(),
  );
  await home.database.run(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('owner', 'company', ?, 'owner', ?)",
    subject,
    Date.now(),
  );
  await home.database.run(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('other', 'company', 'other-person', 'member', ?)",
    Date.now(),
  );
  expect((await request('delete-account', {})).status).toBe(409);
  await home.database.run("UPDATE member SET role = 'owner' WHERE id = 'other'");
  await home.database.run(
    "INSERT INTO account (id, accountId, providerId, userId, refreshToken, createdAt, updatedAt) VALUES ('apple', 'apple-subject', 'apple', ?, 'encrypted-test-token', ?, ?)",
    subject,
    Date.now(),
    Date.now(),
  );
  expect((await request('delete-account', {})).status).toBe(200);
  expect(purge).toHaveBeenCalledWith(org);
  expect(await home.listProvisioningOutbox()).toEqual([]);
  expect(await home.database.all('SELECT * FROM identity_workspace')).toEqual([]);
  expect(await home.database.all('SELECT * FROM identity_personal_org')).toEqual([]);
  await expect(home.ensurePersonalOrg(subject, 'cloud-workspace')).rejects.toThrow('Account required');
  expect(revoke).toHaveBeenCalledWith('encrypted-test-token');
  expect(await home.database.get('SELECT id FROM user WHERE id = ?', subject)).toBeUndefined();
  expect(await home.database.get('SELECT id FROM identity_device')).toBeUndefined();
  expect((await request('identity-token', proof('mint', { org }))).status).toBe(401);
  expect(await (await request('revocations')).json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ subject, deviceId: null, epoch: null })]),
  );
});

it('Unsendbox uses the HTTP sender port and keeps error bodies and addresses out of errors', async () => {
  const transport = vi.fn(async () => new Response('sensitive provider response', { status: 500 }));
  const sender = unsendboxEmailSender(
    { endpoint: 'https://email.test', organizationId: 'org', apiKey: 'secret', from: 'from@example.com' },
    transport,
  );
  await expect(sender.send({ to: 'private@example.com', subject: 'Code', text: '123456' })).rejects.toThrow(
    'Identity email delivery failed',
  );
  expect(transport).toHaveBeenCalledWith(
    'https://email.test/api/v1/organizations/org/messages/send',
    expect.objectContaining({ method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': 'secret' } }),
  );
});

it('freshness accepts the conservative boundary only, and revocation immediately stops minting without re-enabling TOFU', async () => {
  const { home, request, subject, proof, publicKey, time } = await setup();
  const org = await home.personalOrg(subject);
  await request('devices/enroll', proof('enroll', { publicKey }));
  expect(
    (await request('identity-token', proof('mint', { org, issuedAt: time() - 29_999, expiresAt: time() + 30_001 })))
      .status,
  ).toBe(200);
  expect(
    (await request('identity-token', proof('mint', { org, issuedAt: time() + 30_001, expiresAt: time() + 60_001 })))
      .status,
  ).toBe(401);
  expect(
    (await request('identity-token', proof('mint', { org, issuedAt: time(), expiresAt: time() + 60_001 }))).status,
  ).toBe(401);
  await home.database.run('DELETE FROM member WHERE userId = ? AND organizationId = ?', subject, org);
  expect((await request('identity-token', proof('mint', { org }))).status).toBe(403);
  expect((await request('devices/revoke', proof('revoke', { targetDeviceId: 'first-device' }))).status).toBe(200);
  expect((await request('identity-token', proof('mint', { org }))).status).toBe(401);
  expect((await request('devices/enroll', proof('enroll', { publicKey }))).status).toBe(403);
  expect(await (await request('revocations')).json()).toEqual(
    expect.arrayContaining([expect.objectContaining({ subject, deviceId: 'first-device' })]),
  );
});

it('untrusted issuer bodies are bounded and malformed social input is sanitized', async () => {
  const { home, request } = await setup();
  expect((await request('devices/enroll', { padding: 'x'.repeat(17_000) })).status).toBe(413);
  expect((await request('sign-in/social', { padding: 'x'.repeat(17_000) })).status).toBe(413);
  const response = await home.fetch(
    new Request(`${issuer}/api/auth/sign-in/social`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{private@example.com',
    }),
  );
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain('private@example.com');
});

it('accepts a signed-in approval chain; rejects forged, stale and replayed approval', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  const first = await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  expect(await first.json()).toMatchObject({
    trust: 'tofu',
    recoveryCode: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
  });
  const second = s.newDevice('second');
  const approval = signEnvelope(s.keys.privateKey, 'po/device-approval/v1', {
    issuer,
    subject: s.subject,
    newDeviceKey: second.publicKey,
    newDeviceKeyId: 'second',
    approverDeviceKeyId: 'first-device',
    networkId: org,
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  const enrollment = () => ({ ...second.proof('enroll', { org }), approval });
  const unauthenticated = await s.home.fetch(
    new Request(`${issuer}/api/auth/devices/enroll`, {
      method: 'POST',
      body: JSON.stringify(enrollment()),
      headers: { 'content-type': 'application/json' },
    }),
  );
  expect(unauthenticated.status).toBe(401);
  expect(
    (await s.request('devices/enroll', { ...enrollment(), approval: { ...approval, signature: 'forged' } })).status,
  ).toBe(403);
  expect(
    (
      await s.request('devices/enroll', {
        ...enrollment(),
        approval: signEnvelope(s.keys.privateKey, 'po/device-approval/v1', {
          ...approval.payload,
          issuedAt: s.time() - 60_000,
          expiresAt: s.time() + 29_999,
        }),
      })
    ).status,
  ).toBe(403);
  expect((await s.request('devices/enroll', enrollment())).status).toBe(200);
  expect((await s.request('devices/enroll', enrollment())).status).toBe(401);
  const third = s.newDevice('third');
  const chain = signEnvelope(second.keys.privateKey, 'po/device-approval/v1', {
    ...approval.payload,
    newDeviceKey: third.publicKey,
    newDeviceKeyId: 'third',
    approverDeviceKeyId: 'second',
  });
  expect((await s.request('devices/enroll', { ...third.proof('enroll', { org }), approval: chain })).status).toBe(200);
  const status = (await (await s.request('devices')).json()) as { hasEnrolled: boolean; devices: unknown[] };
  expect(status.hasEnrolled).toBe(true);
  expect(status.devices).toHaveLength(3);
  expect(JSON.stringify(status)).not.toContain('"recoveryCode":');
});

it('rendezvous binds a new key, scopes lookup to sign-in and expires with the injected clock', async () => {
  const s = await setup();
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const second = s.newDevice('second');
  const start = await s.request('devices/approval/request', { proof: second.proof('approval-request') });
  const { code } = (await start.json()) as { code: string };
  expect(code).toHaveLength(16);
  const lookup = (await (await s.request(`devices/approval?code=${code}`)).json()) as {
    deviceId: string;
    publicKey: string;
  };
  expect(lookup).toMatchObject({ deviceId: 'second', publicKey: second.publicKey });
  const approval = signEnvelope(s.keys.privateKey, 'po/device-approval/v1', {
    issuer,
    subject: s.subject,
    newDeviceKey: second.publicKey,
    newDeviceKeyId: 'second',
    approverDeviceKeyId: 'first-device',
    networkId: '',
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  expect((await s.request('devices/approval', { code, approval })).status).toBe(200);
  expect(await (await s.request(`devices/approval?code=${code}`)).json()).toMatchObject({ approval });
  expect((await s.request('devices/enroll', { ...second.proof('enroll'), approval })).status).toBe(200);
  s.advance(5 * 60_000);
  expect((await s.request(`devices/approval?code=${code}`)).status).toBe(404);
});

it('validates metadata before enrollment and only records activity from signed proofs', async () => {
  const s = await setup();
  expect(
    (await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey, name: 'x'.repeat(65) }))).status,
  ).toBe(400);
  const signed = s.proof('enroll', { publicKey: s.publicKey, name: 'Original' });
  expect((await s.request('devices/enroll', { ...signed, name: 'Tampered' })).status).toBe(401);
  const enrolled = await s.request(
    'devices/enroll',
    s.proof('enroll', { publicKey: s.publicKey, name: '  My\u0000 phone  ', model: 'iPhone' }),
  );
  expect(enrolled.status).toBe(200);
  expect(await (await s.request('devices')).json()).toMatchObject({
    devices: [{ name: 'My phone', model: 'iPhone', lastActiveAt: s.time() }],
    recoveryCodeCreatedAt: s.time(),
  });
  s.advance(1000);
  expect(await (await s.request('devices')).json()).toMatchObject({ devices: [{ lastActiveAt: s.time() - 1000 }] });
  const second = s.newDevice('second');
  expect(
    (await s.request('devices/approval/request', { proof: second.proof('approval-request', { model: '' }) })).status,
  ).toBe(400);
  const challenge = await s.request('devices/approval/request', {
    proof: second.proof('approval-request', { name: 'New phone', model: 'Pixel' }),
  });
  const { code } = (await challenge.json()) as { code: string };
  expect(await (await s.request(`devices/approval?code=${code}`)).json()).toMatchObject({
    name: 'New phone',
    model: 'Pixel',
    requestedAt: s.time(),
    status: 'pending',
  });
});

it('reject requires a trusted bound signature, refuses replay and disables the pending code', async () => {
  const s = await setup();
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const second = s.newDevice('second');
  const { code } = (await (
    await s.request('devices/approval/request', { proof: second.proof('approval-request') })
  ).json()) as { code: string };
  expect(
    (
      await s.request('devices/approval/reject', {
        code,
        proof: second.proof('approval-reject', { targetDeviceId: 'second' }),
      })
    ).status,
  ).toBe(401);
  expect(
    (
      await s.request('devices/approval/reject', {
        code,
        proof: s.proof('approval-reject', { targetDeviceId: 'wrong-code' }),
      })
    ).status,
  ).toBe(403);
  await s.home.database.run("UPDATE identity_device SET revoked = 1 WHERE id = 'first-device'");
  expect(
    (
      await s.request('devices/approval/reject', {
        code,
        proof: s.proof('approval-reject', { targetDeviceId: 'second' }),
      })
    ).status,
  ).toBe(401);
  await s.home.database.run(
    "UPDATE identity_device SET revoked = 0, organizationId = 'limited' WHERE id = 'first-device'",
  );
  expect(
    (
      await s.request('devices/approval/reject', {
        code,
        proof: s.proof('approval-reject', { targetDeviceId: 'second' }),
      })
    ).status,
  ).toBe(403);
  await s.home.database.run("UPDATE identity_device SET organizationId = NULL WHERE id = 'first-device'");
  const foreign = s.proof('approval-reject', { targetDeviceId: 'second' });
  foreign.signature = sign(
    'sha256',
    attestationBytes(
      'po/identity-mint/v1',
      identityProofFields('https://other.test', s.subject, 'approval-reject', foreign),
    ),
    { key: s.keys.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  expect((await s.request('devices/approval/reject', { code, proof: foreign })).status).toBe(401);
  const proof = s.proof('approval-reject', { targetDeviceId: 'second' });
  expect((await s.request('devices/approval/reject', { code, proof: { ...proof, signature: 'forged' } })).status).toBe(
    401,
  );
  expect((await s.request('devices/approval/reject', { code, proof })).status).toBe(200);
  expect((await s.request('devices/approval/reject', { code, proof })).status).toBe(401);
  expect(await (await s.request(`devices/approval?code=${code}`)).json()).toMatchObject({ status: 'rejected' });
  const approval = signEnvelope(s.keys.privateKey, 'po/device-approval/v1', {
    issuer,
    subject: s.subject,
    newDeviceKey: second.publicKey,
    newDeviceKeyId: 'second',
    approverDeviceKeyId: 'first-device',
    networkId: '',
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  expect((await s.request('devices/approval', { code, approval })).status).toBe(403);
  expect((await s.request('devices/enroll', { ...second.proof('enroll'), approval })).status).toBe(403);
});

it('rotation requires a trusted fresh proof and invalidates the old recovery code', async () => {
  const s = await setup();
  const { recoveryCode: oldCode } = (await (
    await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))
  ).json()) as { recoveryCode: string };
  const second = s.newDevice('second');
  expect((await s.request('devices/recovery/rotate', { proof: second.proof('rotate-recovery-code') })).status).toBe(
    401,
  );
  await s.home.database.run("UPDATE identity_device SET revoked = 1 WHERE id = 'first-device'");
  expect((await s.request('devices/recovery/rotate', { proof: s.proof('rotate-recovery-code') })).status).toBe(401);
  await s.home.database.run(
    "UPDATE identity_device SET revoked = 0, organizationId = 'limited' WHERE id = 'first-device'",
  );
  expect((await s.request('devices/recovery/rotate', { proof: s.proof('rotate-recovery-code') })).status).toBe(403);
  await s.home.database.run("UPDATE identity_device SET organizationId = NULL WHERE id = 'first-device'");
  s.advance(1000);
  const proof = s.proof('rotate-recovery-code');
  expect((await s.request('devices/recovery/rotate', { proof: { ...proof, signature: 'forged' } })).status).toBe(401);
  const rotated = await s.request('devices/recovery/rotate', { proof });
  expect(rotated.status).toBe(200);
  const { recoveryCode, createdAt } = (await rotated.json()) as { recoveryCode: string; createdAt: number };
  expect(recoveryCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(recoveryCode).not.toBe(oldCode);
  expect(createdAt).toBe(s.time());
  expect((await s.request('devices/recovery/rotate', { proof })).status).toBe(401);
  expect(await (await s.request('devices')).json()).toMatchObject({
    recoveryCodeCreatedAt: createdAt,
    devices: [{ lastActiveAt: s.time() }],
  });
  expect(
    (await s.request('devices/recovery/code', { proof: second.proof('recover-code'), recoveryCode: oldCode })).status,
  ).toBe(403);
  expect((await s.request('devices/recovery/code', { proof: second.proof('recover-code'), recoveryCode })).status).toBe(
    200,
  );
});

it('provider discovery exposes configured names only without requiring a cookie', async () => {
  const s = await setup();
  const response = await s.home.fetch(new Request(`${issuer}/api/auth/providers`));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ providers: [], emailOtp: true });
  const home = await createIdentityHome(
    {
      issuer,
      jwtKeyWrap: 'provider-test-secret-0123456789012345',
      socialProviders: { github: { clientId: 'client-id', clientSecret: 'never-expose' } },
    },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1, open: () => openNodeSqliteDatabase(':memory:') },
      email: { async send() {} },
    },
  );
  homes.push(home);
  const configured = await home.fetch(new Request(`${issuer}/api/auth/providers`));
  expect(await configured.json()).toEqual({ providers: ['github'], emailOtp: true });
});

it('first ceremony stores only a slow hash and code recovery is single-use and bumps the feed epoch', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  const { recoveryCode } = (await (
    await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))
  ).json()) as { recoveryCode: string };
  const saved = await s.home.database.get<{ salt: string; hash: string }>(
    'SELECT salt, hash FROM identity_recovery_code',
  );
  expect(saved?.hash).not.toBe(recoveryCode);
  expect(JSON.stringify(saved)).not.toContain(recoveryCode);
  const recovered = s.newDevice('recovered');
  expect(
    (await s.request('devices/recovery/code', { proof: recovered.proof('recover-code'), recoveryCode: 'wrong' }))
      .status,
  ).toBe(403);
  expect(
    (await s.request('devices/recovery/code', { proof: recovered.proof('recover-code'), recoveryCode })).status,
  ).toBe(200);
  expect(await (await s.request('revocations')).json()).toMatchObject([{ subject: s.subject, epoch: 1 }]);
  const token = await s.request('identity-token', recovered.proof('mint', { org }));
  expect(token.status, await token.clone().text()).toBe(200);
  expect(
    (await s.request('devices/recovery/code', { proof: s.newDevice('again').proof('recover-code'), recoveryCode }))
      .status,
  ).toBe(403);
  expect(s.messages.some((m) => m.subject === 'Po recovery completed')).toBe(true);
});

it('72-hour recovery survives restart, can be cancelled by trusted device or email, and never completes early', async () => {
  const s = await setup(true);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const recovered = s.newDevice('recovered');
  const begin = async () => {
    const response = await s.request('devices/recovery/start', { proof: recovered.proof('recover-start') });
    expect(response.status, await response.clone().text()).toBe(200);
    return (await response.json()) as { recoveryId: string; dueAt: number };
  };
  let pending = await begin();
  expect(s.notify).toHaveBeenCalledWith({
    issuer,
    subject: s.subject,
    deviceId: 'first-device',
    recoveryId: pending.recoveryId,
    dueAt: pending.dueAt,
  });
  expect(s.schedule).toHaveBeenLastCalledWith(pending.dueAt);
  expect(
    (
      await s.request('devices/recovery/cancel', {
        proof: s.proof('cancel-recovery', { targetDeviceId: pending.recoveryId }),
      })
    ).status,
  ).toBe(200);
  expect(await s.home.database.get('SELECT id FROM identity_recovery')).toBeUndefined();
  pending = await begin();
  const email = s.messages.filter((m) => m.subject === 'Po recovery started').at(-1)!;
  const token = new URL(email.text.split('Cancel: ')[1]).searchParams.get('token')!;
  const cancellationPage = await s.home.fetch(new Request(`${issuer}/api/auth/devices/recovery/cancel?token=${token}`));
  expect(cancellationPage.status).toBe(200);
  expect(await s.home.database.get('SELECT id FROM identity_recovery')).toBeDefined();
  const cancelled = await s.home.fetch(
    new Request(`${issuer}/api/auth/devices/recovery/cancel`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cancelToken: token }),
    }),
  );
  expect(cancelled.status).toBe(200);
  expect((await s.request('devices/recovery/cancel', { cancelToken: token })).status).toBe(403);
  pending = await begin();
  await s.restart();
  expect(s.schedule).toHaveBeenLastCalledWith(pending.dueAt);
  s.advance(72 * 60 * 60_000 - 1);
  await s.home.runDueRecovery();
  expect(await s.home.database.get('SELECT id FROM identity_device WHERE id = ?', 'recovered')).toBeUndefined();
  s.advance(1);
  await s.home.runDueRecovery();
  expect(await s.home.database.get('SELECT trust FROM identity_device WHERE id = ?', 'recovered')).toEqual({
    trust: 'recovered',
  });
  expect(s.schedule).toHaveBeenLastCalledWith(undefined);
  expect(await (await s.request('revocations')).json()).toMatchObject([{ subject: s.subject, epoch: 1 }]);
  expect(s.messages.filter((m) => m.subject === 'Po recovery completed')).toHaveLength(1);
  await s.home.runDueRecovery();
  expect(s.messages.filter((m) => m.subject === 'Po recovery completed')).toHaveLength(1);
});

it('org admin recovery is limited to that org and cannot approve unrestricted enrollment', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const recovered = s.newDevice('org-device');
  const pending = (await (
    await s.request('devices/recovery/start', { proof: recovered.proof('recover-start') })
  ).json()) as { recoveryId: string };
  expect(
    (
      await s.request('devices/recovery/admin-approve', {
        proof: s.proof('admin-approve', { org, targetDeviceId: pending.recoveryId }),
      })
    ).status,
  ).toBe(200);
  expect((await s.request('identity-token', recovered.proof('mint', { org }))).status).toBe(200);
  await s.home.database.run(
    "INSERT INTO organization (id, name, slug, createdAt) VALUES ('other-org', 'Other', 'other-org', ?)",
    s.time(),
  );
  await s.home.database.run(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('other-member', 'other-org', ?, 'owner', ?)",
    s.subject,
    s.time(),
  );
  expect((await s.request('identity-token', recovered.proof('mint', { org: 'other-org' }))).status).toBe(403);
  const next = s.newDevice('next');
  const approval = signEnvelope(recovered.keys.privateKey, 'po/device-approval/v1', {
    issuer,
    subject: s.subject,
    newDeviceKey: next.publicKey,
    newDeviceKeyId: 'next',
    approverDeviceKeyId: 'org-device',
    networkId: org,
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  expect((await s.request('devices/enroll', { ...next.proof('enroll', { org }), approval })).status).toBe(403);
});

it('hub enrollment only accepts a hub key previously claimed by the enrolled person', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const enrollment = signEnvelope(s.host.privateKey, 'po/hub-enrollment/v1', {
    issuer,
    subject: s.subject,
    hostId: 'own-hub',
    hostPublicKey: s.hostKey,
    deviceKeyId: 'first-device',
    devicePublicKey: s.publicKey,
    pairingId: 'qr-first',
    pairedAt: s.time(),
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  const claim = signEnvelope(s.keys.privateKey, 'po/hub-claim/v1', {
    issuer,
    subject: s.subject,
    hostId: 'own-hub',
    hostPublicKey: s.hostKey,
    networkId: org,
    deviceKeyId: 'first-device',
    enrollment,
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  const next = s.newDevice('next');
  const hubEnrollment = signEnvelope(s.host.privateKey, 'po/hub-enrollment/v1', {
    ...enrollment.payload,
    deviceKeyId: 'next',
    devicePublicKey: next.publicKey,
    pairingId: 'qr-next',
  });
  expect((await s.request('devices/enroll', { ...next.proof('enroll'), hubEnrollment })).status).toBe(403);
  expect((await s.request('hubs/claim', { claim })).status).toBe(200);
  expect((await s.request('hubs/claim', { claim })).status).toBe(401);
  expect((await s.request('devices/enroll', { ...next.proof('enroll'), hubEnrollment })).status).toBe(200);
});

it('runs the shared host-neutral recovery protocol on Node SQLite without logging addresses', async () => {
  const diagnostics = [vi.spyOn(console, 'log'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'error')];
  try {
    expect(
      await deviceTrustAcceptance(
        { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
        NodeWebSecurityCryptoLive,
      ),
    ).toEqual({
      envelopeRoundTrip: true,
      codeRecovery: 200,
      cancel: 200,
      restored: true,
      early: false,
      completed: true,
      epoch: 2,
      pushes: 4,
      completionEmails: 2,
      idle: true,
    });
    expect(
      diagnostics
        .flatMap((spy) => spy.mock.calls)
        .flat()
        .join(' '),
    ).not.toContain('recovery@example.com');
  } finally {
    for (const spy of diagnostics) spy.mockRestore();
  }
});

it('recovery monotonically advances the epoch, preserves device trust and refuses non-current grants', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  const { recoveryCode } = (await (
    await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))
  ).json()) as { recoveryCode: string };
  const recovered = s.newDevice('recovered');
  expect(
    (await s.request('devices/recovery/code', { proof: recovered.proof('recover-code'), recoveryCode })).status,
  ).toBe(200);
  expect(await s.home.database.get('SELECT enrollmentEpoch FROM identity_device WHERE id = ?', 'recovered')).toEqual({
    enrollmentEpoch: 1,
  });
  expect((await s.request('identity-token', s.proof('mint', { org }))).status).toBe(200);
  const delegate = async (revocationEpoch?: number) => {
    const grant = signEnvelope(s.keys.privateKey, 'po/grant/v1', {
      issuer,
      subject: s.subject,
      deviceKeyId: 'first-device',
      networkId: org,
      grantId: crypto.randomUUID(),
      workspaceId: 'workspace',
      callingHostId: 'host',
      targetHostId: 'target',
      operations: ['calendar.list'],
      constraints: {},
      notBefore: s.time(),
      issuedAt: s.time(),
      expiresAt: s.time() + 90_000,
      redelegable: false as const,
      ...(revocationEpoch === undefined ? {} : { revocationEpoch }),
    });
    const proof = s.proof('delegate', { org, grant });
    proof.signature = sign(
      'sha256',
      attestationBytes('po/identity-mint/v1', identityProofFields(issuer, s.subject, 'delegate', proof)),
      { key: s.host.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    return s.request('delegated-token', proof);
  };
  for (const value of [undefined, -1, 0.5, 0, 2]) expect((await delegate(value)).status).toBe(403);
  expect((await delegate(1)).status).toBe(200);
  for (const value of [0, 1])
    await expect(
      s.home.database.run('UPDATE identity_epoch SET epoch = ? WHERE subject = ?', value, s.subject),
    ).rejects.toThrow();
  await s.home.runDueRecovery();
  expect(await s.home.database.get('SELECT epoch FROM identity_epoch WHERE subject = ?', s.subject)).toEqual({
    epoch: 1,
  });
  expect(await (await s.request('revocations')).json()).toMatchObject([{ epoch: 1 }]);
});

it('accepts signed self-reported software assurance and keeps it through delayed recovery', async () => {
  const s = await setup();
  const proof = s.proof('enroll', { publicKey: s.publicKey, assurance: 'software' });
  expect((await s.request('devices/enroll', { ...proof, assurance: 'hardware' })).status).toBe(401);
  expect((await s.request('devices/enroll', proof)).status).toBe(200);
  expect(await (await s.request('devices')).json()).toMatchObject({
    devices: [{ deviceId: 'first-device', assurance: 'software', revocationEpoch: 0 }],
  });
  const recovered = s.newDevice('recovered');
  expect(
    (await s.request('devices/recovery/start', { proof: recovered.proof('recover-start', { assurance: 'software' }) }))
      .status,
  ).toBe(200);
  s.advance(72 * 60 * 60_000);
  await s.home.runDueRecovery();
  expect(
    await s.home.database.get(
      'SELECT assurance, enrollmentEpoch, lastActiveAt FROM identity_device WHERE id = ?',
      'recovered',
    ),
  ).toEqual({ assurance: 'software', enrollmentEpoch: 1, lastActiveAt: null });
});

it('host device-key lookup refuses unauthorized, stale, replayed and out-of-scope requests before returning registry keys', async () => {
  const result = await deviceKeyAcceptance(
    { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
    NodeWebSecurityCryptoLive,
  );
  expect(result.refusals).toEqual(Array.from({ length: 12 }, () => ({ status: 404, body: '{"error":"Not found"}' })));
  expect(result).toMatchObject({
    claimed: 200,
    accepted: 200,
    correctKey: true,
    adapter: true,
    multiOrg: true,
    member: 200,
    revoked: true,
    recovered: 200,
    epoch: 2,
    feed: 200,
  });
});

it('opens an existing v2 registry in place without losing old device, hub or outbox data', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-identity-v2-'));
  temporaryDirectories.push(directory);
  const filename = path.join(directory, 'identity.sqlite');
  const old = await openNodeSqliteDatabase(filename);
  await old.exec(`
    CREATE TABLE identity_registry_migrations (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), version INTEGER NOT NULL CHECK(version >= 0)) STRICT;
    INSERT INTO identity_registry_migrations VALUES (1, 2);
    CREATE TABLE identity_enrolled (subject TEXT PRIMARY KEY);
    CREATE TABLE identity_device (id TEXT PRIMARY KEY, subject TEXT NOT NULL, publicKey TEXT NOT NULL, jkt TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, trust TEXT NOT NULL DEFAULT 'tofu', organizationId TEXT, enrollmentEpoch INTEGER NOT NULL DEFAULT 0, assurance TEXT);
    CREATE TABLE identity_nonce (subject TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY(subject, nonce));
    CREATE TABLE identity_revocation (sequence INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, deviceId TEXT, createdAt INTEGER NOT NULL, epoch INTEGER);
    CREATE TABLE identity_revoked_grant (id TEXT PRIMARY KEY);
    CREATE TABLE identity_apple (subject TEXT PRIMARY KEY, ciphertext TEXT NOT NULL);
    CREATE TABLE identity_outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE identity_epoch (subject TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
    CREATE TABLE identity_recovery_code (subject TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL);
    CREATE TABLE identity_recovery (id TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE, deviceId TEXT NOT NULL UNIQUE, publicKey TEXT NOT NULL, jkt TEXT NOT NULL, assurance TEXT, dueAt INTEGER NOT NULL, cancelHash TEXT NOT NULL);
    CREATE TABLE identity_envelope (signature TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL);
    CREATE TABLE identity_approval (code TEXT PRIMARY KEY, subject TEXT NOT NULL, deviceId TEXT NOT NULL, publicKey TEXT NOT NULL, org TEXT NOT NULL, expiresAt INTEGER NOT NULL, approval TEXT);
    CREATE TABLE identity_hub (hostId TEXT PRIMARY KEY, subject TEXT NOT NULL, publicKey TEXT NOT NULL);
    INSERT INTO identity_device (id, subject, publicKey, jkt) VALUES ('legacy-device', 'legacy', 'public-key', 'thumbprint');
    INSERT INTO identity_hub VALUES ('legacy-hub', 'legacy', 'host-key');
    INSERT INTO identity_outbox VALUES ('legacy-job', 'purge', 'legacy-org');
    INSERT INTO identity_epoch VALUES ('legacy', 2);
  `);
  await old.close();
  const home = await createIdentityHome(
    { issuer, filename, jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789' },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
      email: { async send() {} },
    },
  );
  homes.push(home);
  expect(await home.database.get('SELECT version FROM identity_registry_migrations')).toEqual({ version: 18 });
  expect(await home.database.get('SELECT count(*) AS n FROM rateLimit')).toEqual({ n: 0 });
  expect(
    await home.database.get(
      'SELECT publicKey, trust, name, model, lastActiveAt FROM identity_device WHERE id = ?',
      'legacy-device',
    ),
  ).toEqual({ publicKey: 'public-key', trust: 'tofu', name: null, model: null, lastActiveAt: null });
  expect(await home.database.get('SELECT revoked FROM identity_hub WHERE hostId = ?', 'legacy-hub')).toEqual({
    revoked: 0,
  });
  expect(await home.database.all('SELECT * FROM identity_hub_network')).toEqual([]);
  await home.ackProvisioningOutbox('legacy-job');
  expect(await home.database.get('SELECT payload FROM identity_outbox WHERE id = ?', 'legacy-job')).toEqual({
    payload: 'legacy-org',
  });
  expect(await home.listProvisioningOutbox()).toEqual([]);
  await expect(home.database.run('UPDATE identity_epoch SET epoch = 1 WHERE subject = ?', 'legacy')).rejects.toThrow(
    'Recovery epoch must increase',
  );
});

it('issues real device-signed rosters, bumps epochs and excludes removed members', async () => {
  const t = await setup();
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const link = async () =>
    (await (await t.networkRequest('/api/networks/own-hub-link', {})).json()) as { networkId: string };
  const [a, b] = await Promise.all([link(), link()]);
  expect(a.networkId).toBe(b.networkId);
  const network = a.networkId;
  const base = `/api/networks/${network}`;
  const metadata = await (await t.request('roster-metadata')).json();
  expect(metadata).toEqual({ issuer, rosterPublicKey: t.home.rosterIssuerPublicKey() });
  expect(Object.keys(metadata).sort()).toEqual(['issuer', 'rosterPublicKey']);
  const initial = await t.home.networkRoster(t.subject, network);
  const entry = signEnvelope(t.keys.privateKey, 'po/roster/v1', {
    hostId: 'hub-1',
    networkId: network,
    owner: { issuer, subject: t.subject },
    publicKey: t.hostKey,
    endpoints: [],
    voter: true,
    deviceKeyId: 'first-device',
    issuedAt: t.time(),
    expiresAt: t.time() + 3600_000,
  });
  const added = await t.networkRequest(`${base}/hosts`, { entry });
  expect(added.status, await added.clone().text()).toBe(200);
  // A member reads an unsigned view; hosts and voters read the issuer-signed snapshot.
  const view = (await added.json()) as SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;
  expect(view).not.toHaveProperty('signature');
  const roster = await t.home.networkRoster(t.subject, network);
  const { genesis, ...memberPayload } = roster.payload;
  expect(genesis).toMatchObject({ hostId: entry.payload.hostId, epoch: roster.payload.epoch });
  expect(view.payload).toEqual(memberPayload);
  expect(roster.payload.epoch).toBe(initial.payload.epoch + 1);
  expect(verifyEnvelope(t.home.rosterIssuerPublicKey(), 'po/roster/v1', roster, t.time())).toBe(true);
  const trust = {
    issuerPublicKey: t.home.rosterIssuerPublicKey(),
    pinnedDevice: (_host: string, person: { subject: string }, keyId: string) =>
      person.subject === t.subject && keyId === 'first-device' ? t.publicKey : undefined,
  };
  expect(applyRoster(initialRosterState(network), view, trust, t.time())).toBeUndefined();
  let state = applyRoster(initialRosterState(network), roster, trust, t.time())!;
  expect(state.hosts.map((h) => h.hostId)).toEqual(['hub-1']);
  const rotated = signEnvelope(t.keys.privateKey, 'po/roster/v1', { ...entry.payload, publicKey: t.publicKey });
  const rotation = await t.home.registerRosterHost(t.subject, network, rotated);
  expect(rotation.payload.epoch).toBe(roster.payload.epoch + 1);
  state = applyRoster(state, rotation, trust, t.time())!;
  expect(state.hosts[0].publicKey).toBe(t.publicKey);

  expect(
    applyRoster(initialRosterState(network), roster, { ...trust, pinnedDevice: () => undefined }, t.time()),
  ).toBeUndefined();
  await t.home.database.run(
    'INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)',
    'guest',
    'Guest',
    'guest@example.com',
    1,
    t.time(),
    t.time(),
  );
  await t.home.database.run(
    'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
    'guest-member',
    network,
    'guest',
    'member',
    t.time(),
  );
  const invited = await t.home.networkRoster(t.subject, network);
  expect(invited.payload.epoch).toBe(rotation.payload.epoch + 1);
  state = applyRoster(state, invited, trust, t.time())!;
  expect(state).toBeDefined();
  await expect(
    t.home.registerRosterChange(
      'guest',
      network,
      signEnvelope(t.keys.privateKey, 'po/roster/v1', {
        networkId: network,
        epoch: invited.payload.epoch + 1,
        hostId: 'hub-1',
        signerKeyId: 'first-device',
        change: { kind: 'evict' },
        issuedAt: t.time(),
        expiresAt: t.time() + 3600_000,
      }),
    ),
  ).rejects.toThrow('Owner or admin');
  await expect(t.home.networkRoster('outsider', network)).rejects.toThrow('Membership');
  await expect(
    t.home.registerRosterHost('outsider', network, {
      ...entry,
      payload: { ...entry.payload, owner: { issuer, subject: 'outsider' } },
    }),
  ).rejects.toThrow('Membership');
  await t.home.database.run('DELETE FROM member WHERE organizationId=? AND userId=?', network, t.subject);
  const removed = await t.home.networkRoster('guest', network);
  expect(removed.payload.epoch).toBe(invited.payload.epoch + 1);
  expect(removed.payload.hosts).toEqual([]);
  state = applyRoster(state, removed, trust, t.time())!;
  expect(state.hosts).toEqual([]);
  expect(state.tombstones).toContain('hub-1');
});

it('admits fresh host roster proofs and refuses replay, wrong path and eviction', async () => {
  const t = await setup();
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const network = await t.home.personalOrg(t.subject);
  const path = `/api/networks/${network}/roster`;
  const entry: SignedFederationEnvelope<FederationRosterHost, 'po/roster/v1'> = signEnvelope(
    t.keys.privateKey,
    'po/roster/v1',
    {
      hostId: 'hub',
      networkId: network,
      owner: { issuer, subject: t.subject },
      publicKey: t.hostKey,
      endpoints: [],
      voter: true,
      deviceKeyId: 'first-device',
      issuedAt: t.time(),
      expiresAt: t.time() + 3600_000,
    },
  );
  const added = await t.home.registerRosterHost(t.subject, network, entry);
  const proof = (override = {}) =>
    signEnvelope(t.host.privateKey, 'po/host-request/v1', {
      networkId: network,
      hostId: 'hub',
      destination: issuer,
      method: 'GET',
      path,
      nonce: crypto.randomUUID(),
      issuedAt: t.time(),
      expiresAt: t.time() + 60_000,
      ...override,
    });
  const get = (p: ReturnType<typeof proof>, enrollment = false) =>
    t.home.fetch(
      new Request(issuer + path, {
        headers: { 'x-po-roster-proof': JSON.stringify(p), ...(enrollment ? { 'x-po-roster-enrollment': '1' } : {}) },
      }),
    );
  const signed = proof();
  const legacy = await get(signed);
  expect(legacy.status).toBe(200);
  expect(await legacy.json()).toMatchObject({ tag: 'po/roster/v1', payload: { genesis: added.payload.genesis } });
  const member = await t.networkRequest(path, undefined, { 'x-po-roster-enrollment': '1' });
  expect(member.status).toBe(200);
  const viewOnly = await member.json();
  expect(viewOnly).not.toHaveProperty('enrollment');
  expect(viewOnly).not.toHaveProperty('payload.genesis');
  const evidence = async (hostId = 'hub') => {
    const fresh = proof({ hostId });
    const result = await get(fresh, true);
    expect(result.status).toBe(200);
    const { roster, enrollment } = (await result.json()) as {
      roster: typeof added;
      enrollment: SignedFederationEnvelope<
        { networkId: string; epoch: number; nonce: string; devices: unknown[]; issuedAt: number; expiresAt: number },
        'po/roster/v1'
      >;
    };
    const key = t.home.rosterIssuerPublicKey();
    expect(verifyEnvelope(key, 'po/roster/v1', roster, t.time())).toBe(true);
    expect(verifyEnvelope(key, 'po/roster/v1', enrollment, t.time())).toBe(true);
    expect(enrollment.payload).toMatchObject({
      networkId: network,
      epoch: roster.payload.epoch,
      nonce: fresh.payload.nonce,
      issuedAt: t.time(),
      expiresAt: t.time() + 600_000,
    });
    return enrollment.payload.devices;
  };
  await t.home.database.run(
    "INSERT INTO identity_device(id,subject,publicKey,jkt) VALUES ('unused',?,?, 'unused')",
    t.subject,
    t.publicKey,
  );
  const devices = [{ issuer, subject: t.subject, keyId: 'first-device', publicKey: t.publicKey }];
  expect(await evidence()).toEqual(devices);
  await t.home.database.run("UPDATE identity_device SET organizationId='other' WHERE id='first-device'");
  expect(await evidence()).toEqual([]);
  await t.home.database.run("UPDATE identity_device SET organizationId=NULL, revoked=1 WHERE id='first-device'");
  expect(await evidence()).toEqual([]);
  await t.home.database.run("UPDATE identity_device SET organizationId=?, revoked=0 WHERE id='first-device'", network);
  expect((await get(signed)).status).toBe(401);
  expect((await get(proof({ path: '/wrong' }))).status).toBe(401);
  const change: SignedFederationEnvelope<FederationRosterChange, 'po/roster/v1'> = signEnvelope(
    t.keys.privateKey,
    'po/roster/v1',
    {
      networkId: network,
      epoch: added.payload.epoch + 1,
      hostId: 'hub',
      signerKeyId: 'first-device',
      change: { kind: 'evict' },
      issuedAt: t.time(),
      expiresAt: t.time() + 3600_000,
    },
  );
  const response = await t.networkRequest(`/api/networks/${network}/changes`, { change });
  expect(response.status, await response.clone().text()).toBe(200);
  const view = (await response.json()) as SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;
  expect(view.payload.epoch).toBe(added.payload.epoch + 1);
  const evicted = await t.home.networkRoster(t.subject, network);
  expect(view.payload.changes).toEqual(evicted.payload.changes);
  const trust = { issuerPublicKey: t.home.rosterIssuerPublicKey(), pinnedDevice: () => t.publicKey };
  const state = applyRoster(initialRosterState(network), added, trust, t.time())!;
  expect(applyRoster(state, evicted, trust, t.time())?.tombstones).toContain('hub');
  const later = await t.home.registerRosterHost(
    t.subject,
    network,
    signEnvelope(t.keys.privateKey, 'po/roster/v1', { ...entry.payload, hostId: 'hub-2' }),
  );
  expect(later.payload.changes).toEqual([change]);
  expect(applyRoster(state, later, trust, t.time())?.tombstones).toContain('hub');
  expect((await get(proof())).status).toBe(401);
  expect(await t.home.hostKey(network, 'hub')).toBeUndefined();
  await t.home.registerRosterChange(
    t.subject,
    network,
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...change.payload,
      epoch: later.payload.epoch + 1,
      hostId: 'hub-2',
    }),
  );
  await t.home.registerCloudRosterHost(t.subject, network, {
    hostId: 'cloud',
    publicKey: t.hostKey,
    endpoints: ['https://cloud.example'],
  });
  await t.home.database.run(
    "INSERT INTO identity_device(id,subject,publicKey,jkt) VALUES ('issuer-roster',?,?, 'reserved')",
    t.subject,
    t.publicKey,
  );
  // Only eviction changes still name this device. The Cloud signer is not a device.
  expect(await evidence('cloud')).toEqual(devices);
});

it('refuses unverifiable roster submissions without changing epoch, eviction or consumer applicability', async () => {
  const t = await setup();
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const network = await t.home.personalOrg(t.subject);
  const base = `/api/networks/${network}`;
  const entry = signEnvelope(t.keys.privateKey, 'po/roster/v1', {
    hostId: 'hub',
    networkId: network,
    owner: { issuer, subject: t.subject },
    publicKey: t.hostKey,
    endpoints: [],
    voter: true,
    deviceKeyId: 'first-device',
    issuedAt: t.time(),
    expiresAt: t.time() + 3600_000,
  });
  const added = await t.home.registerRosterHost(t.subject, network, entry);
  await t.home.database.run(
    'INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)',
    'admin',
    'Admin',
    'admin@example.com',
    1,
    t.time(),
    t.time(),
  );
  await t.home.database.run(
    'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
    'admin-member',
    network,
    'admin',
    'admin',
    t.time(),
  );
  const admin = t.newDevice('admin-device');
  await t.home.database.run(
    'INSERT INTO identity_device (id,subject,publicKey,jkt) VALUES (?,?,?,?)',
    'admin-device',
    'admin',
    admin.publicKey,
    'admin-thumbprint',
  );
  const before = await t.home.networkRoster(t.subject, network);
  const trust = {
    issuerPublicKey: t.home.rosterIssuerPublicKey(),
    pinnedDevice: (_host: string, person: { subject: string }, keyId: string) =>
      person.subject === t.subject && keyId === 'first-device' ? t.publicKey : undefined,
  };
  const state = applyRoster(initialRosterState(network), added, trust, t.time())!;
  const unchanged = async () => {
    const after = await t.home.networkRoster(t.subject, network);
    expect(after.payload).toEqual(before.payload);
    expect(await t.home.hostKey(network, 'hub')).toBe(t.hostKey);
    expect(await t.home.database.get('SELECT evicted FROM identity_roster_host WHERE hostId=?', 'hub')).toEqual({
      evicted: 0,
    });
    expect(applyRoster(state, after, trust, t.time())?.hosts.map((h) => h.hostId)).toEqual(['hub']);
  };
  const refuseHost = async (input: unknown) => {
    expect((await t.networkRequest(`${base}/hosts`, { entry: input })).status).toBe(400);
    await unchanged();
  };
  await refuseHost({ ...entry, signature: 'junk' });
  await refuseHost(
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...entry.payload,
      owner: { issuer, subject: 'admin' },
    }),
  );
  const revoked = t.newDevice('revoked-device');
  await t.home.database.run(
    'INSERT INTO identity_device (id,subject,publicKey,jkt,revoked) VALUES (?,?,?,?,1)',
    'revoked-device',
    t.subject,
    revoked.publicKey,
    'revoked-thumbprint',
  );
  await refuseHost(
    signEnvelope(revoked.keys.privateKey, 'po/roster/v1', {
      ...entry.payload,
      deviceKeyId: 'revoked-device',
    }),
  );
  await refuseHost(
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...entry.payload,
      issuedAt: t.time() + 30_001,
    }),
  );
  const payload: FederationRosterChange = {
    networkId: network,
    epoch: before.payload.epoch + 1,
    hostId: 'hub',
    signerKeyId: 'first-device',
    change: { kind: 'evict' },
    issuedAt: t.time(),
    expiresAt: t.time() + 3600_000,
  };
  const refuseChange = async (
    change: SignedFederationEnvelope<FederationRosterChange, 'po/roster/v1'>,
    submitter = t.subject,
  ) => {
    await expect(t.home.registerRosterChange(submitter, network, change)).rejects.toMatchObject({ status: 400 });
    await unchanged();
  };
  const valid = signEnvelope(t.keys.privateKey, 'po/roster/v1', payload);
  await refuseChange({ ...valid, signature: 'junk' });
  await refuseChange(
    signEnvelope(admin.keys.privateKey, 'po/roster/v1', { ...payload, signerKeyId: 'admin-device' }),
    'admin',
  );
  await refuseChange(
    signEnvelope(admin.keys.privateKey, 'po/roster/v1', {
      ...payload,
      signerKeyId: 'admin-device',
      change: { kind: 'voter', voter: true },
    }),
    'admin',
  );
  await refuseChange(
    signEnvelope(revoked.keys.privateKey, 'po/roster/v1', { ...payload, signerKeyId: 'revoked-device' }),
  );
  await refuseChange(
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...payload,
      signerKeyId: 'hub',
      change: { kind: 'term', term: 1 },
    }),
  );
  await refuseChange(
    signEnvelope(t.host.privateKey, 'po/roster/v1', {
      ...payload,
      change: { kind: 'term', term: 1 },
    }),
  );
  const evicted = await t.home.registerRosterChange(
    t.subject,
    network,
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...payload,
      issuedAt: t.time() - 120_000,
      expiresAt: t.time() - 60_000,
    }),
  );
  expect(evicted.payload.epoch).toBe(before.payload.epoch + 1);
  expect(await t.home.hostKey(network, 'hub')).toBeUndefined();
  expect(applyRoster(state, evicted, trust, t.time())?.tombstones).toContain('hub');
});

it('verifies durable entries as of issuance and term changes against a current voter host key', async () => {
  const t = await setup();
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const network = await t.home.personalOrg(t.subject);
  const entry = signEnvelope(t.keys.privateKey, 'po/roster/v1', {
    networkId: network,
    hostId: 'hub',
    owner: { issuer, subject: t.subject },
    publicKey: t.hostKey,
    endpoints: [],
    voter: false,
    deviceKeyId: 'first-device',
    issuedAt: t.time() - 120_000,
    expiresAt: t.time() - 60_000,
  });
  let roster = await t.home.registerRosterHost(t.subject, network, entry);
  const term = () =>
    signEnvelope(t.host.privateKey, 'po/roster/v1', {
      networkId: network,
      hostId: 'hub',
      epoch: roster.payload.epoch + 1,
      signerKeyId: 'hub',
      change: { kind: 'term' as const, term: 1 },
      issuedAt: t.time(),
      expiresAt: t.time() + 60_000,
    });
  await expect(t.home.registerRosterChange(t.subject, network, term())).rejects.toMatchObject({ status: 400 });
  expect((await t.home.networkRoster(t.subject, network)).payload.epoch).toBe(roster.payload.epoch);
  const trust = { issuerPublicKey: t.home.rosterIssuerPublicKey(), pinnedDevice: () => t.publicKey };
  expect(
    applyRoster(initialRosterState(network), await t.home.networkRoster(t.subject, network), trust, t.time()),
  ).toBeDefined();
  roster = await t.home.registerRosterHost(
    t.subject,
    network,
    signEnvelope(t.keys.privateKey, 'po/roster/v1', { ...entry.payload, voter: true }),
  );
  roster = await t.home.registerRosterChange(
    t.subject,
    network,
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      networkId: network,
      hostId: 'hub',
      epoch: roster.payload.epoch + 1,
      signerKeyId: 'first-device',
      change: { kind: 'voter', voter: true },
      issuedAt: t.time() - 120_000,
      expiresAt: t.time() - 60_000,
    }),
  );
  const changed = await t.home.registerRosterChange(t.subject, network, term());
  expect(applyRoster(initialRosterState(network), changed, trust, t.time())?.term).toBe(1);
});

it('accepts a real identity member token and signs the cloud entry with issuer public-only metadata', async () => {
  const t = await setup();
  const network = await t.home.personalOrg(t.subject);
  const enroll = await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }));
  expect(enroll.status).toBe(200);
  const minted = await t.request('identity-token', t.proof('mint', { org: network }));
  expect(minted.status).toBe(200);
  const { token } = (await minted.json()) as { token: string };
  const path = `/api/networks/${network}/roster`;
  const request = (value: string) =>
    t.home.fetch(new Request(`${issuer}${path}`, { headers: { authorization: `Bearer ${value}` } }));
  expect((await request(token)).status).toBe(200);
  expect((await request(token + 'bad')).status).toBe(401);
  const roster = await t.home.registerCloudRosterHost(t.subject, network, {
    hostId: 'po-cloud',
    publicKey: t.hostKey,
    endpoints: ['https://cloud.example'],
  });
  const pins = await t.home.rosterPins(t.subject, network);
  const state = applyRoster(
    initialRosterState(network),
    roster,
    {
      issuerPublicKey: t.home.rosterIssuerPublicKey(),
      cloud: { hostId: 'po-cloud', issuer, origin: 'https://cloud.example' },
      pinnedDevice: (host, person, keyId) =>
        pins.find(
          (p) => p.hostId === host && p.subject === person.subject && p.issuer === person.issuer && p.keyId === keyId,
        )?.publicKey,
    },
    t.time(),
  );
  expect(state?.hosts.map((h) => h.hostId)).toEqual(['po-cloud']);
  expect(await t.home.hostKey(network, 'po-cloud')).toBe(t.hostKey);
  await t.home.database.run('DELETE FROM member WHERE organizationId=? AND userId=?', network, t.subject);
  expect((await request(token)).status).toBe(401);
});

it('refuses missing, ambiguous or noncanonical Cloud endpoints before enrollment', async () => {
  const t = await setup();
  const network = await t.home.personalOrg(t.subject);
  const before = await t.home.networkRoster(t.subject, network);
  const origin = 'https://cloud.example';
  for (const endpoints of [
    undefined,
    [],
    [origin, origin],
    ['bad'],
    ['http://cloud.example'],
    ['https://user@cloud.example'],
    ['https://CLOUD.example'],
    [origin + ':443'],
    [origin + '/'],
    [origin + '/path'],
    [origin + '?query'],
    [origin + '#fragment'],
  ]) {
    await expect(
      t.home.registerCloudRosterHost(t.subject, network, { hostId: 'cloud', publicKey: t.hostKey, endpoints }),
    ).rejects.toMatchObject({ status: 400 });
  }
  expect((await t.home.networkRoster(t.subject, network)).payload).toMatchObject({
    epoch: before.payload.epoch,
    hosts: [],
  });
});

it('keeps issuer and ordinary device enrollments distinct in mixed rosters', async () => {
  const t = await setup();
  const network = await t.home.personalOrg(t.subject);
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const cloud = { hostId: 'cloud', publicKey: t.hostKey, endpoints: ['https://cloud.example:8443'] };
  const first = await t.home.registerCloudRosterHost(t.subject, network, cloud);
  expect(first.payload.genesis).toEqual({
    hostId: cloud.hostId,
    publicKey: cloud.publicKey,
    enrollmentGeneration: 1,
    epoch: first.payload.epoch,
  });
  const signed = first.payload.hosts[0]!;
  expect(signed.payload).toMatchObject({ ...cloud, deviceKeyId: 'issuer-roster' });
  expect(verifyEnvelope(t.home.rosterIssuerPublicKey(), 'po/roster/v1', signed, t.time())).toBe(true);
  await expect(t.home.registerRosterHost(t.subject, network, signed)).rejects.toMatchObject({ status: 400 });
  const device = (hostId: string) =>
    signEnvelope(t.keys.privateKey, 'po/roster/v1', {
      ...signed.payload,
      hostId,
      publicKey: t.publicKey,
      deviceKeyId: 'first-device',
      endpoints: [],
    });
  const mixed = await t.home.registerRosterHost(t.subject, network, device('node'));
  await expect(t.home.registerRosterHost(t.subject, network, device('cloud'))).rejects.toMatchObject({ status: 409 });
  await expect(t.home.registerCloudRosterHost(t.subject, network, { ...cloud, hostId: 'node' })).rejects.toMatchObject({
    status: 409,
  });
  const refreshed = await t.home.registerCloudRosterHost(t.subject, network, cloud);
  expect(refreshed.payload.genesis).toEqual(first.payload.genesis);
  expect(refreshed.payload.hosts).toHaveLength(2);
  expect(refreshed.payload.hosts).toEqual(mixed.payload.hosts);
  expect(refreshed.payload.epoch).toBe(mixed.payload.epoch);
});

it('anchors exactly the first concurrent voter, not later keys or member views', async () => {
  const t = await setup(true);
  const network = await t.home.personalOrg(t.subject);
  expect((await t.request('devices/enroll', t.proof('enroll', { publicKey: t.publicKey }))).status).toBe(200);
  const node = (voter: boolean, publicKey = t.publicKey) =>
    t.home.registerRosterHost(
      t.subject,
      network,
      signEnvelope(t.keys.privateKey, 'po/roster/v1', {
        networkId: network,
        owner: { issuer, subject: t.subject },
        hostId: 'node',
        publicKey,
        deviceKeyId: 'first-device',
        endpoints: [],
        voter,
        issuedAt: t.time(),
        expiresAt: t.time() + 3600_000,
      }),
    );
  const cloud = (publicKey = t.hostKey) =>
    t.home.registerCloudRosterHost(t.subject, network, {
      hostId: 'cloud',
      publicKey,
      endpoints: ['https://cloud.example'],
    });
  expect(await t.home.database.all('SELECT networkId FROM identity_genesis_pending')).toEqual([{ networkId: network }]);
  const pending = await node(false);
  expect(pending.payload).not.toHaveProperty('genesis');
  const registrations = await Promise.all([node(true), cloud()]);
  expect(await t.home.database.all('SELECT networkId FROM identity_genesis_pending')).toEqual([]);
  const first = registrations.find((r) => r.payload.epoch === pending.payload.epoch + 1)!;
  const { hostId, publicKey } = first.payload.hosts.find((h) => h.payload.voter)!.payload;
  const genesis = { hostId, publicKey, enrollmentGeneration: 1, epoch: first.payload.epoch };
  for (const roster of registrations) {
    expect(roster.payload.genesis).toEqual(genesis);
    expect(verifyEnvelope(t.home.rosterIssuerPublicKey(), 'po/roster/v1', roster, t.time())).toBe(true);
    expect((await t.home.memberRosterView(t.subject, network, roster)).payload).not.toHaveProperty('genesis');
  }
  expect((await cloud()).payload.genesis).toEqual(genesis);
  await expect(t.home.database.run('UPDATE identity_roster_genesis SET epoch=epoch+1')).rejects.toThrow(
    'Immutable roster genesis',
  );
  await expect(t.home.database.run('DELETE FROM identity_roster_genesis')).rejects.toThrow('Immutable roster genesis');
  const rotated = t.newDevice('rotated').publicKey;
  await node(true, rotated);
  await cloud(rotated);
  await t.restart();
  expect((await t.home.networkRoster(t.subject, network)).payload.genesis).toEqual(genesis);
  expect(await t.home.database.all('SELECT * FROM identity_roster_genesis')).toEqual([
    { networkId: network, ...genesis },
  ]);
});

it('never reconstructs genesis for pre-v18 organizations, even on a new enrollment', async () => {
  const t = await setup(true);
  const network = await t.home.personalOrg(t.subject);
  const cloud = (hostId: string) =>
    t.home.registerCloudRosterHost(t.subject, network, {
      hostId,
      publicKey: t.hostKey,
      endpoints: ['https://cloud.example'],
    });
  const old = await cloud('first');
  await t.home.database.exec(removeV18);
  await t.home.database.run('UPDATE identity_registry_migrations SET version=17');
  await t.restart();
  const restored = await cloud('first');
  expect(restored.payload.hosts).toEqual(old.payload.hosts);
  expect(restored.payload.epoch).toBe(old.payload.epoch);
  expect(restored.payload).not.toHaveProperty('genesis');
  expect((await cloud('second')).payload).not.toHaveProperty('genesis');
});

it('keeps a legacy PKCS8 roster pin and refuses a wrong-curve replacement', async () => {
  const t = await setup(true);
  const network = await t.home.personalOrg(t.subject);
  async function installKey(namedCurve: string) {
    const pair = generateKeyPairSync('ec', { namedCurve });
    const encrypted = await symmetricEncrypt({
      key: t.jwtKeyWrap,
      data: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    });
    await t.home.database.run('UPDATE identity_roster_key SET ciphertext=? WHERE id=1', encrypted);
    return pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  }
  const pin = await installKey('prime256v1');
  await t.restart();
  expect(t.home.rosterIssuerPublicKey()).toBe(pin);
  const roster = await t.home.networkRoster(t.subject, network);
  expect(verifyEnvelope(pin, 'po/roster/v1', roster, t.time())).toBe(true);
  const tampered = { ...roster, payload: { ...roster.payload, epoch: roster.payload.epoch + 1 } };
  expect(verifyEnvelope(pin, 'po/roster/v1', tampered, t.time())).toBe(false);
  await installKey('secp384r1');
  await expect(t.restart()).rejects.toThrow();
});

it('adds Better Auth MFA to pre-plugin accounts without changing their sessions or device recovery', async () => {
  const t = await setup(true);
  await t.home.database.run('DROP TABLE twoFactor');
  await t.home.database.run('ALTER TABLE user DROP COLUMN twoFactorEnabled');
  await t.restart();
  expect((await t.request('devices')).status).toBe(200);
  expect(await t.home.database.get('SELECT twoFactorEnabled FROM user WHERE id=?', t.subject)).toEqual({
    twoFactorEnabled: null,
  });
  expect(
    await t.home.database.get("SELECT name FROM sqlite_master WHERE name='identity_auth_twoFactor_userId'"),
  ).toBeDefined();
  expect((await t.request('two-factor/enable', {})).status).toBe(200);
  await t.restart();
  expect((await t.request('devices')).status).toBe(200);
  expect((await t.home.database.all('SELECT id FROM twoFactor')).length).toBe(1);
});
it('persists the issuer key and roster across reopen without creating a workspace for own links', async () => {
  const t = await setup(true);
  const network = await t.home.personalOrg(t.subject);
  const key = t.home.rosterIssuerPublicKey();
  const first = await t.home.registerCloudRosterHost(t.subject, network, {
    hostId: 'cloud',
    publicKey: t.hostKey,
    endpoints: ['https://cloud.example'],
  });
  await t.home.database.run(
    'INSERT INTO user (id,name,email,emailVerified,createdAt,updatedAt) VALUES (?,?,?,?,?,?)',
    'other',
    'Other',
    'other@example.com',
    1,
    t.time(),
    t.time(),
  );
  await t.home.database.run(
    'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
    'other-member',
    network,
    'other',
    'member',
    t.time(),
  );
  const before = await t.home.networkRoster('other', network);
  const repeated = await t.home.registerCloudRosterHost('other', network, {
    hostId: 'cloud',
    publicKey: t.hostKey,
    endpoints: ['https://cloud.example'],
  });
  expect(repeated.payload.epoch).toBe(before.payload.epoch);
  expect(repeated.payload.hosts[0]).toEqual(first.payload.hosts[0]);
  expect(await t.home.personalOrg('other')).not.toBe(network);
  await t.restart();
  expect(t.home.rosterIssuerPublicKey()).toBe(key);
  const restored = await t.home.networkRoster(t.subject, network);
  expect(restored.payload.epoch).toBe(repeated.payload.epoch);
  expect(restored.payload.hosts).toEqual(repeated.payload.hosts);
  expect(verifyEnvelope(key, 'po/roster/v1', restored, t.time())).toBe(true);
  expect(await t.home.database.get('SELECT count(*) AS n FROM identity_workspace')).toEqual({ n: 0 });
});

it.each(['organization/delete', 'delete-account'])(
  'keeps the purge interval exact for %s on a ticking clock',
  async (action) => {
    const s = await setup(false, 1);
    const org = await s.home.personalOrg(s.subject);
    const response = await s.request(action, action === 'organization/delete' ? { organizationId: org } : {});
    expect(response.status, await response.clone().text()).toBe(200);
    const { purgeDueAt, deletedAt } = (await response.json()) as { purgeDueAt: number; deletedAt: number };
    expect(purgeDueAt - deletedAt).toBe(30 * 24 * 60 * 60_000);
  },
);

it('records both verified issuer spellings but never delivers a substituted raw issuer', async () => {
  const rawIssuer = issuer + '/';
  const s = await setup(false, 0, undefined, rawIssuer);
  s.purgeAccount.mockResolvedValueOnce({ status: 'pending' });
  expect((await s.request('delete-account', {})).status).toBe(200);
  expect(s.purgeAccount).toHaveBeenCalledWith({ issuer, rawIssuer, subject: s.subject });
  await s.home.database.run(
    "UPDATE identity_outbox SET payload=json_set(payload,'$.rawIssuer','https://wrong.example') WHERE kind='purge-account'",
  );
  s.advance(1000);
  expect(await s.home.drainOutbox()).toMatchObject({ pending: 1 });
  expect(s.purgeAccount).toHaveBeenCalledTimes(1);
});

it('rolls account deletion back if purge admission fails', async () => {
  const s = await setup();
  await s.home.database.exec(
    "CREATE TRIGGER fail_account BEFORE INSERT ON identity_outbox WHEN NEW.kind='purge-account' BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END",
  );
  await expect(s.request('delete-account', {})).rejects.toThrow('outbox unavailable');
  expect(await s.home.database.get('SELECT id FROM user WHERE id=?', s.subject)).toEqual({ id: s.subject });
  expect(s.purgeAccount).not.toHaveBeenCalled();
});

it('retries account purge independently until a nonempty completion receipt survives restart', async () => {
  const s = await setup(true);
  s.purgeAccount
    .mockResolvedValueOnce({ status: 'pending' })
    .mockResolvedValueOnce({ status: 'complete', receipt: ' ' });
  expect((await s.request('delete-account', {})).status).toBe(200);
  expect(s.purgeAccount).toHaveBeenCalledWith({ issuer, subject: s.subject });
  await s.restart();
  s.advance(30 * 24 * 60 * 60_000 + 1);
  expect(await s.home.overduePurges(s.time())).toMatchObject([{ kind: 'purge-account', attempts: 1 }]);
  expect(await s.home.drainOutbox()).toMatchObject({ pending: 1 });
  s.advance(2000);
  expect(await s.home.drainOutbox()).toEqual({ pending: 0, failed: [] });
  expect(s.purgeAccount).toHaveBeenCalledTimes(3);
});

it('deletes an own-link-only account with a receipt and durable overdue purge retries across restart', async () => {
  const s = await setup(true);
  const org = await s.home.personalOrg(s.subject);
  s.purge.mockRejectedValue(new Error('offline'));
  const response = await s.request('delete-account', {});
  expect(response.status).toBe(200);
  const receipt = (await response.json()) as { deleted: boolean; deletedAt: number; purgeDueAt: number };
  expect(receipt).toEqual({ deleted: true, deletedAt: s.time(), purgeDueAt: s.time() + 30 * 24 * 60 * 60_000 });
  expect(await s.home.database.get('SELECT id FROM organization WHERE id=?', org)).toBeUndefined();
  const tombstone = await s.home.networkRoster(s.subject, org);
  expect(tombstone.payload).toMatchObject({ deletedAt: s.time(), members: [], hosts: [], changes: [] });
  expect(verifyEnvelope(s.home.rosterIssuerPublicKey(), 'po/roster/v1', tombstone, s.time())).toBe(true);
  await s.restart();
  expect(await s.home.overduePurges(receipt.purgeDueAt)).toEqual([]);
  s.advance(30 * 24 * 60 * 60_000 + 1);
  expect(await s.home.overduePurges(s.time())).toMatchObject([
    { payload: org, attempts: 1, due_at: receipt.purgeDueAt },
  ]);
  await s.home.drainOutbox();
  expect(await s.home.overduePurges(s.time())).toMatchObject([{ attempts: 2 }]);
  s.purge.mockResolvedValue({ status: 'complete', receipt: org });
  s.advance(2000);
  await s.home.drainOutbox();
  expect(await s.home.overduePurges(s.time())).toEqual([]);
});

it('routes org deletion through owner authorization and publishes a permanent signed empty roster', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  await s.home.database.run("UPDATE member SET role='admin' WHERE organizationId=?", org);
  expect((await s.request('organization/delete', { organizationId: org })).status).toBe(403);
  await s.home.database.run("UPDATE member SET role='owner' WHERE organizationId=?", org);
  const before = await s.home.networkRoster(s.subject, org);
  // An orphan avatar (no member row for its trigger) is still dropped with the org.
  await s.home.database.run("INSERT INTO member_avatar VALUES (?, 'ghost', 'image/png', 'x', 0)", org);
  const response = await s.request('organization/delete', { organizationId: org });
  expect(response.status, await response.clone().text()).toBe(200);
  const snapshot = await s.home.networkRoster(s.subject, org);
  expect(snapshot.payload.epoch).toBeGreaterThan(before.payload.epoch);
  expect(snapshot.payload).toMatchObject({ deletedAt: s.time(), members: [], hosts: [], changes: [] });
  expect(s.purge).toHaveBeenCalledWith(org);
  expect(await s.home.database.get('SELECT count(*) AS n FROM member_avatar WHERE org = ?', org)).toEqual({ n: 0 });
  await expect(
    s.home.registerCloudRosterHost(s.subject, org, {
      hostId: 'late',
      publicKey: s.hostKey,
      endpoints: ['https://cloud.example'],
    }),
  ).rejects.toThrow();
  await expect(s.home.allocateWorkspace(s.subject, org)).rejects.toThrow();
});

it('lets a member device evict its own host but not another member host', async () => {
  const s = await setup();
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const org = await s.home.personalOrg(s.subject);
  const roster = await s.home.registerRosterHost(
    s.subject,
    org,
    signEnvelope(s.keys.privateKey, 'po/roster/v1', {
      networkId: org,
      hostId: 'own',
      owner: { issuer, subject: s.subject },
      publicKey: s.hostKey,
      deviceKeyId: 'first-device',
      voter: false,
      endpoints: [],
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
    }),
  );
  await s.home.database.run("UPDATE member SET role='member' WHERE organizationId=?", org);
  const current = await s.home.networkRoster(s.subject, org);
  const change = signEnvelope(s.keys.privateKey, 'po/roster/v1', {
    networkId: org,
    hostId: 'own',
    epoch: current.payload.epoch + 1,
    signerKeyId: 'first-device',
    change: { kind: 'evict' as const },
    issuedAt: s.time(),
    expiresAt: s.time() + 3600_000,
  });
  expect(current.payload.epoch).toBeGreaterThan(roster.payload.epoch);
  const result = await s.networkRequest(`/api/networks/${org}/changes`, { change });
  expect(result.status, await result.clone().text()).toBe(200);
  expect(await result.json()).toMatchObject({ payload: { hosts: [] } });
  const evicted = await s.home.networkRoster(s.subject, org);
  expect(await s.home.hostKey(org, 'own')).toBeUndefined();
  const trust = {
    issuerPublicKey: s.home.rosterIssuerPublicKey(),
    pinnedDevice: (hostId: string, person: { issuer: string; subject: string }, keyId: string) =>
      hostId === 'own' && person.issuer === issuer && person.subject === s.subject && keyId === 'first-device'
        ? s.publicKey
        : undefined,
  };
  const state = applyRoster(initialRosterState(org), current, trust, s.time())!;
  expect(state.hosts).toHaveLength(1);
  expect(applyRoster(state, evicted, trust, s.time())?.tombstones).toEqual(['own']);
});

it('rotates issuer JWT keys with one-hour overlap and supports emergency removal', async () => {
  const s = await setup();
  const first = (await (await s.request('jwks')).json()) as { keys: { kid: string }[] };
  const old = first.keys[0]!.kid;
  const next = await s.home.rotateIssuerKey();
  expect(await (await s.request('jwks')).json()).toMatchObject({
    keys: expect.arrayContaining([expect.objectContaining({ kid: old }), expect.objectContaining({ kid: next.id })]),
  });
  const expiry = await s.home.database.get<{ expiresAt: string }>('SELECT expiresAt FROM jwks WHERE id=?', old);
  expect(new Date(expiry!.expiresAt).getTime()).toBe(s.time());
  const org = await s.home.personalOrg(s.subject);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const minted = await s.request('identity-token', s.proof('mint', { org }));
  expect(minted.status, await minted.clone().text()).toBe(200);
  const { token } = (await minted.json()) as { token: string };
  expect(JSON.parse(Buffer.from(token.split('.')[0]!, 'base64url').toString()).kid).toBe(next.id);
  await s.home.rotateIssuerKey(old);
  expect(
    ((await (await s.request('jwks')).json()) as { keys: { kid: string }[] }).keys.some((k) => k.kid === old),
  ).toBe(false);
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => s.time() + 3600_000);
  try {
    expect(
      ((await (await s.request('jwks')).json()) as { keys: { kid: string }[] }).keys.some((k) => k.kid === next.id),
    ).toBe(false);
  } finally {
    clock.mockRestore();
  }
});

it('claims without a network and rekeys the claimed host only through its original pinned owner device', async () => {
  const s = await setup();
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const claim = (host = s.host, keyId = 'first-device', device = s.keys, devicePublicKey = s.publicKey) => {
    const hostPublicKey = host.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    return signEnvelope(device.privateKey, 'po/hub-claim/v1', {
      issuer,
      subject: s.subject,
      hostId: 'own',
      hostPublicKey,
      deviceKeyId: keyId,
      enrollment: signEnvelope(host.privateKey, 'po/hub-enrollment/v1', {
        issuer,
        subject: s.subject,
        hostId: 'own',
        hostPublicKey,
        deviceKeyId: keyId,
        devicePublicKey,
        pairingId: crypto.randomUUID(),
        pairedAt: s.time(),
        issuedAt: s.time(),
        expiresAt: s.time() + 60_000,
      }),
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
    });
  };
  expect((await s.request('hubs/claim', { claim: claim() })).status).toBe(200);
  expect(await s.home.database.all('SELECT * FROM organization')).toEqual([]);
  const rotated = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  expect((await s.request('hubs/claim', { claim: claim(rotated) })).status).toBe(200);
  const org = await s.home.personalOrg(s.subject);
  const publicKey = rotated.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  await s.home.registerRosterHost(
    s.subject,
    org,
    signEnvelope(s.keys.privateKey, 'po/roster/v1', {
      networkId: org,
      hostId: 'own',
      owner: { issuer, subject: s.subject },
      publicKey,
      deviceKeyId: 'first-device',
      voter: false,
      endpoints: [],
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
    }),
  );
  expect(await s.home.hostKey(org, 'own')).toBe(publicKey);
  expect(await s.home.database.get('SELECT publicKey FROM identity_hub WHERE hostId=?', 'own')).toEqual({ publicKey });
});

it.each(['host', 'target'])(
  'refuses delegated mint after %s eviction despite the calling-host fallback',
  async (removedHost) => {
    const s = await setup();
    const org = await s.home.personalOrg(s.subject);
    await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
    const entry = signEnvelope(s.keys.privateKey, 'po/roster/v1', {
      networkId: org,
      hostId: removedHost,
      owner: { issuer, subject: s.subject },
      publicKey: s.hostKey,
      deviceKeyId: 'first-device',
      voter: false,
      endpoints: [],
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
    });
    const added = await s.home.registerRosterHost(s.subject, org, entry);
    const grant = signEnvelope(s.keys.privateKey, 'po/grant/v1', {
      issuer,
      subject: s.subject,
      deviceKeyId: 'first-device',
      grantId: 'before-host-eviction',
      networkId: org,
      workspaceId: 'ws',
      callingHostId: 'host',
      targetHostId: 'target',
      operations: ['calendar.list'],
      constraints: {},
      notBefore: s.time(),
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
      redelegable: false as const,
    });
    const mint = () => s.request('delegated-token', s.proof('delegate', { org, grant }, s.host));
    expect((await mint()).status).toBe(200);
    await s.home.registerRosterChange(
      s.subject,
      org,
      signEnvelope(s.keys.privateKey, 'po/roster/v1', {
        networkId: org,
        hostId: removedHost,
        epoch: added.payload.epoch + 1,
        signerKeyId: 'first-device',
        change: { kind: 'evict' as const },
        issuedAt: s.time(),
        expiresAt: s.time() + 60_000,
      }),
    );
    expect((await mint()).status).toBe(403);
  },
);

it('removes an offline hub atomically with exact signed epochs and retains historical receipt evidence', async () => {
  const s = await setup(true);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  const org = await s.home.personalOrg(s.subject);
  const claim = (generation = 1) =>
    signEnvelope(s.keys.privateKey, 'po/hub-claim/v1', {
      issuer,
      subject: s.subject,
      hostId: 'offline-hub',
      hostPublicKey: s.hostKey,
      deviceKeyId: 'first-device',
      enrollmentGeneration: generation,
      enrollment: signEnvelope(s.host.privateKey, 'po/hub-enrollment/v1', {
        issuer,
        subject: s.subject,
        hostId: 'offline-hub',
        hostPublicKey: s.hostKey,
        deviceKeyId: 'first-device',
        devicePublicKey: s.publicKey,
        enrollmentGeneration: generation,
        pairingId: crypto.randomUUID(),
        pairedAt: s.time(),
        issuedAt: s.time(),
        expiresAt: s.time() + 60_000,
      }),
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
    });
  const originalClaim = claim();
  expect((await s.request('hubs/claim', { claim: originalClaim })).status).toBe(200);
  const entry = signEnvelope(s.keys.privateKey, 'po/roster/v1', {
    networkId: org,
    hostId: 'offline-hub',
    owner: { issuer, subject: s.subject },
    publicKey: s.hostKey,
    deviceKeyId: 'first-device',
    voter: false,
    endpoints: [],
    issuedAt: s.time(),
    expiresAt: s.time() + 3600_000,
  });
  let roster = await s.home.registerRosterHost(s.subject, org, entry);
  const change = (epoch = roster.payload.epoch + 1) =>
    signEnvelope(s.keys.privateKey, 'po/roster/v1', {
      networkId: org,
      hostId: 'offline-hub',
      epoch,
      signerKeyId: 'first-device',
      change: { kind: 'evict' as const },
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
    });
  const removal = (changes = [change()]) =>
    signEnvelope(s.keys.privateKey, 'po/hub-removal/v1', {
      issuer,
      subject: s.subject,
      hostId: 'offline-hub',
      hostPublicKey: s.hostKey,
      deviceKeyId: 'first-device',
      nonce: crypto.randomUUID(),
      changes,
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
    });
  const request = (proof: ReturnType<typeof removal>) => s.networkRequest('/api/networks/remove-hub', proof);
  const valid = removal();
  expect((await request({ ...valid, signature: 'forged' })).status).toBe(403);
  expect(
    (
      await request(
        signEnvelope(s.keys.privateKey, 'po/hub-removal/v1', {
          ...valid.payload,
          enrollmentGeneration: 2,
        }),
      )
    ).status,
  ).toBe(409);
  expect((await request(removal([]))).status).toBe(409);
  expect((await request(removal([change(roster.payload.epoch)]))).status).toBe(409);
  expect(await s.home.hostKey(org, 'offline-hub')).toBe(s.hostKey);
  expect((await s.home.networkRoster(s.subject, org)).payload.epoch).toBe(roster.payload.epoch);
  const results = await Promise.all([request(valid), request(valid)]);
  expect(results.map((response) => response.status).sort((a, b) => a - b)).toEqual([200, 409]);
  const response = results.find((result) => result.status === 200)!;
  const receipt = await response.json();
  expect(receipt).toMatchObject({
    tag: 'po/hub-removal-receipt/v1',
    payload: { removal: valid, voterChange: 'not-required' },
  });
  expect(await s.home.hostKey(org, 'offline-hub')).toBeUndefined();
  await expect(s.home.registerRosterHost(s.subject, org, entry)).rejects.toMatchObject({ status: 409 });
  expect((await s.request('hubs/claim', { claim: originalClaim })).status).toBe(409);
  await s.restart();
  const receiptPath = '/api/networks/hub-removal-receipt';
  const proof = signEnvelope(s.host.privateKey, 'po/host-request/v1', {
    hostId: 'offline-hub',
    enrollmentGeneration: 1,
    destination: issuer,
    method: 'GET',
    path: receiptPath,
    nonce: crypto.randomUUID(),
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  const read = () =>
    s.home.fetch(new Request(`${issuer}${receiptPath}`, { headers: { 'x-po-roster-proof': JSON.stringify(proof) } }));
  const historical = await read();
  expect(historical.status).toBe(200);
  expect(await historical.json()).toEqual(receipt);
  expect((await read()).status).toBe(401);
  expect(await s.home.hostKey(org, 'offline-hub')).toBeUndefined();
  s.advance(1);
  expect((await s.request('hubs/claim', { claim: claim(2) })).status).toBe(200);
  await expect(s.home.registerRosterHost(s.subject, org, entry)).rejects.toMatchObject({ status: 409 });
  roster = await s.home.registerRosterHost(
    s.subject,
    org,
    signEnvelope(s.keys.privateKey, 'po/roster/v1', { ...entry.payload, enrollmentGeneration: 2 }),
  );
  expect(roster.payload.hosts[0].payload).toMatchObject({ hostId: 'offline-hub', enrollmentGeneration: 2 });
  expect(await s.home.hostKey(org, 'offline-hub')).toBe(s.hostKey);
});

it('Better Auth removal and membership re-add never revive previously signed grants', async () => {
  const s = await setup();
  const org = await s.home.personalOrg(s.subject);
  await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
  await s.request('email-otp/send-verification-otp', { email: 'owner@example.com', type: 'sign-in' });
  const signedIn = await s.request('sign-in/email-otp', {
    email: 'owner@example.com',
    otp: /\b\d{6}\b/.exec(s.messages.at(-1)!.text)![0],
    name: 'Other',
  });
  expect(signedIn.status, await signedIn.clone().text()).toBe(200);
  const other = (await signedIn.json()) as { user: { id: string } };
  const cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
  // Seed the second owner; the removal below goes through Better Auth.
  await s.home.database.run(
    'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
    'other-owner',
    org,
    other.user.id,
    'owner',
    s.time(),
  );
  const otherRequest = (path: string, body: unknown) => s.networkRequest(`/api/auth/${path}`, body, { cookie });
  const grant = signEnvelope(s.keys.privateKey, 'po/grant/v1', {
    issuer,
    subject: s.subject,
    deviceKeyId: 'first-device',
    grantId: 'before-removal',
    networkId: org,
    workspaceId: 'ws',
    callingHostId: 'host',
    targetHostId: 'target',
    operations: ['calendar.list'],
    constraints: {},
    notBefore: s.time(),
    issuedAt: s.time(),
    expiresAt: s.time() + 3600_000,
    redelegable: false as const,
  });
  const mint = () => {
    const proof = s.proof('delegate', { org, grant }, s.host);
    return s.request('delegated-token', proof);
  };
  expect((await mint()).status).toBe(200);
  const member = await s.home.memberAuthState(s.subject, org);
  const lease = await s.home.acquireDeliveryLease({
    org,
    subject: s.subject,
    incarnation: member!.incarnation,
    roleRevision: member!.roleRevision,
    sessionObjectId: 'session',
  });
  const removed = await otherRequest('organization/remove-member', {
    organizationId: org,
    memberIdOrEmail: 'person@example.com',
  });
  expect(removed.status, await removed.clone().text()).toBe(200);
  expect(await removed.json()).toMatchObject({ state: 'draining', effectiveBy: lease!.expiresAt });
  expect((await mint()).status).toBe(403);
  // Re-adding goes through a real invitation and acceptance.
  const invited = await otherRequest('organization/invite-member', {
    organizationId: org,
    email: 'person@example.com',
    role: 'member',
  });
  expect(invited.status, await invited.clone().text()).toBe(200);
  const invitationId = ((await invited.json()) as { id: string }).id;
  const accepted = await s.request('organization/accept-invitation', { invitationId });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect((await s.request('identity-token', s.proof('mint', { org }))).status).toBe(200);
  expect((await mint()).status).toBe(403);
});

it('rate limits OTP sends and sign-ins per Cloudflare client IP in the identity database', async () => {
  const s = await setup();
  const otp = (path: string, ip: string, body: unknown) =>
    s.home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
        body: JSON.stringify(body),
      }),
    );
  const send = (ip: string, email = 'flood@example.com') =>
    otp('email-otp/send-verification-otp', ip, { email, type: 'sign-in' });
  for (let attempt = 0; attempt < 3; attempt++) expect((await send('203.0.113.7')).status).toBe(200);
  const limited = await send('203.0.113.7');
  expect(limited.status).toBe(429);
  expect(Number(limited.headers.get('x-retry-after'))).toBeGreaterThan(0);
  // Another client is not starved by the flooding one.
  expect((await send('198.51.100.9', 'other@example.com')).status).toBe(200);
  // Nor can it flood the same inbox: mail to one address is limited across every client.
  const inbox = await send('192.0.2.44');
  expect(inbox.status).toBe(429);
  expect(await inbox.json()).toMatchObject({ code: 'EMAIL_SEND_LIMITED' });
  const signIn = () => otp('sign-in/email-otp', '203.0.113.8', { email: 'flood@example.com', otp: '000000' });
  for (let attempt = 0; attempt < 3; attempt++) expect((await signIn()).status).not.toBe(429);
  expect((await signIn()).status).toBe(429);
  // Internal calls carry no client IP and are never throttled into one shared bucket.
  for (let attempt = 0; attempt < 6; attempt++) {
    const jwks = await s.home.fetch(new Request(`${issuer}/api/auth/jwks`));
    expect(jwks.status).toBe(200);
  }
  for (let attempt = 0; attempt < 4; attempt++) {
    const unkeyed = await s.home.fetch(
      new Request(`${issuer}/api/auth/email-otp/send-verification-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'po://' },
        body: JSON.stringify({ email: `internal-${attempt}@example.com`, type: 'sign-in' }),
      }),
    );
    expect(unkeyed.status).toBe(200);
  }
});

it('rate-limit buckets persist across an identity home restart', async () => {
  const s = await setup(true);
  const send = () =>
    s.home.fetch(
      new Request(`${issuer}/api/auth/email-otp/send-verification-otp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.10' },
        body: JSON.stringify({ email: 'restart@example.com', type: 'sign-in' }),
      }),
    );
  for (let attempt = 0; attempt < 3; attempt++) expect((await send()).status).toBe(200);
  await s.restart();
  expect((await send()).status).toBe(429);
});

it('adds the rate-limit table to a Better Auth schema created before database rate limits', async () => {
  const s = await setup(true);
  await s.home.database.exec(removeV17);
  await s.home.database.run('DROP TABLE rateLimit');
  await s.home.database.run('UPDATE identity_registry_migrations SET version = 8');
  await s.restart();
  expect(await s.home.database.get('SELECT version FROM identity_registry_migrations')).toEqual({ version: 18 });
  const sent = await s.home.fetch(
    new Request(`${issuer}/api/auth/email-otp/send-verification-otp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.11' },
      body: JSON.stringify({ email: 'upgrade@example.com', type: 'sign-in' }),
    }),
  );
  expect(sent.status, await sent.text()).toBe(200);
  expect((await s.home.database.get<{ n: number }>('SELECT count(*) AS n FROM rateLimit'))!.n).toBeGreaterThan(0);
});

/** Signs a second person in through email OTP and returns a cookie-carrying client for them. */
async function signInPerson(s: Awaited<ReturnType<typeof setup>>, email: string) {
  const call = (path: string, body: unknown, cookie = '') =>
    s.home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  expect((await call('email-otp/send-verification-otp', { email, type: 'sign-in' })).status).toBe(200);
  const response = await call('sign-in/email-otp', {
    email,
    otp: /\b\d{6}\b/.exec(s.messages.at(-1)!.text)![0],
    name: email,
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!;
  const subject = ((await response.json()) as { user: { id: string } }).user.id;
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const proof = (action: string, overrides: Partial<IdentityProof> = {}): IdentityProof => {
    const payload = {
      deviceId: `${subject}-device`,
      org: '',
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
      nonce: crypto.randomUUID(),
      signature: '',
      ...overrides,
    };
    payload.signature = sign(
      'sha256',
      attestationBytes('po/identity-mint/v1', identityProofFields(issuer, subject, action, payload)),
      { key: keys.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    return payload;
  };
  return {
    subject,
    keys,
    publicKey,
    proof,
    auth: (path: string, body: unknown) => call(path, body, cookie),
    fetch: (path: string, init: RequestInit = {}) =>
      s.home.fetch(
        new Request(`${issuer}${path}`, { ...init, headers: { cookie, ...(init.headers as Record<string, string>) } }),
      ),
  };
}

/** The setup person as a client of the same shape as signInPerson. */
function ownerClient(s: Awaited<ReturnType<typeof setup>>) {
  return {
    fetch: (path: string, init: RequestInit = {}) =>
      s.home.fetch(
        new Request(`${issuer}${path}`, {
          ...init,
          headers: { cookie: s.cookie, ...(init.headers as Record<string, string>) },
        }),
      ),
  };
}

async function teamWithFriend(s: Awaited<ReturnType<typeof setup>>) {
  const created = await s.request('organization/create', { name: 'Team', slug: 'team' });
  expect(created.status, await created.clone().text()).toBe(200);
  const team = ((await created.json()) as { id: string }).id;
  const friend = await signInPerson(s, 'friend@example.com');
  await s.home.database.run(
    "INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES ('friend-member', ?, ?, 'member', ?)",
    team,
    friend.subject,
    s.time(),
  );
  return { team, friend, outsider: await signInPerson(s, 'outsider@example.com') };
}

it('signed-in people create organizations and invite verified members; ensurePersonalOrg still provisions', async () => {
  const s = await setup();
  const created = await s.request('organization/create', { name: 'Team', slug: 'team' });
  expect(created.status, await created.clone().text()).toBe(200);
  const team = ((await created.json()) as { id: string }).id;
  expect(await s.home.orgRole(s.subject, team)).toBe('owner');
  const allocation = await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace');
  expect(await s.home.orgRole(s.subject, allocation.orgId)).toBe('owner');
  const invited = await s.request('organization/invite-member', {
    organizationId: team,
    email: 'friend@example.com',
    role: 'member',
  });
  expect(invited.status, await invited.clone().text()).toBe(200);
  const invitationId = ((await invited.json()) as { id: string }).id;
  expect(s.messages.at(-1)).toMatchObject({ to: 'friend@example.com', text: expect.stringContaining(invitationId) });
  const stranger = await signInPerson(s, 'stranger@example.com');
  expect((await stranger.auth('organization/accept-invitation', { invitationId })).status).toBe(403);
  const friend = await signInPerson(s, 'friend@example.com');
  const accepted = await friend.auth('organization/accept-invitation', { invitationId });
  expect(accepted.status, await accepted.clone().text()).toBe(200);
  expect(await s.home.orgRole(friend.subject, team)).toBe('member');
  await expect(s.home.orgRole(stranger.subject, team)).rejects.toThrow('Membership required');
});

it('filters discovery by issuer-held visibility and lets only owners or admins share hosts with the org', async () => {
  const s = await setup();
  expect((await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))).status).toBe(200);
  const { team, friend, outsider } = await teamWithFriend(s);
  const owner = ownerClient(s);
  const hostEntry = (hostId: string, subject: string, deviceKeyId: string, keys: typeof s.keys) =>
    signEnvelope(keys.privateKey, 'po/roster/v1', {
      hostId,
      networkId: team,
      owner: { issuer, subject },
      publicKey: s.hostKey,
      endpoints: [`wss://${hostId}.example`],
      voter: false,
      deviceKeyId,
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
    });
  await s.home.registerRosterHost(s.subject, team, hostEntry('owner-hub', s.subject, 'first-device', s.keys));
  expect((await friend.auth('devices/enroll', friend.proof('enroll', { publicKey: friend.publicKey }))).status).toBe(
    200,
  );
  await s.home.registerRosterHost(
    friend.subject,
    team,
    hostEntry('friend-hub', friend.subject, `${friend.subject}-device`, friend.keys),
  );
  // A host registered before visibility existed has no row and stays org-visible.
  const legacyEntry = hostEntry('legacy-hub', s.subject, 'first-device', s.keys);
  await s.home.database.run(
    'INSERT INTO identity_roster_host (networkId, hostId, subject, entry) VALUES (?, ?, ?, ?)',
    team,
    'legacy-hub',
    s.subject,
    JSON.stringify(legacyEntry),
  );
  expect(
    await s.home.database.all('SELECT hostId, visibility FROM host_visibility WHERE org = ? ORDER BY hostId', team),
  ).toEqual([
    { hostId: 'friend-hub', visibility: 'member' },
    { hostId: 'owner-hub', visibility: 'member' },
  ]);
  const signedRoster = await s.home.networkRoster(s.subject, team);
  const visible = async (person: { fetch: typeof friend.fetch }) => {
    const response = await person.fetch(`/api/networks/${team}/hosts/visible`);
    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.text();
    const body = JSON.parse(text) as { hosts: { entry: typeof legacyEntry; owned: boolean }[] };
    return { text, ids: body.hosts.map((host) => host.entry.payload.hostId), body };
  };
  const friendView = await visible(friend);
  expect(friendView.body.hosts.map((host) => [host.entry.payload.hostId, host.owned])).toEqual([
    ['friend-hub', true],
    ['legacy-hub', false],
  ]);
  // The hidden host's endpoint never leaves the issuer; returned entries are the signed C6 bytes.
  expect(friendView.text).not.toContain('owner-hub');
  expect(friendView.body.hosts[1]!.entry).toEqual(legacyEntry);
  expect((await visible(owner)).ids).toEqual(['legacy-hub', 'owner-hub']);
  expect((await outsider.fetch(`/api/networks/${team}/hosts/visible`)).status).toBe(403);

  for (const [hostId, subject, deviceId] of [
    ['owner-hub', s.subject, 'first-device'],
    ['friend-hub', friend.subject, `${friend.subject}-device`],
  ])
    await s.home.database.run(
      'INSERT INTO identity_hub (hostId,subject,publicKey,deviceKeyId) VALUES (?,?,?,?)',
      hostId,
      subject,
      s.hostKey,
      deviceId,
    );
  const authorization = (hostId: string, visibility: string, person = owner) => {
    const isFriend = person === friend;
    return signEnvelope(isFriend ? friend.keys.privateKey : s.keys.privateKey, 'po/host-visibility/v1', {
      issuer,
      subject: isFriend ? friend.subject : s.subject,
      networkId: team,
      hostId,
      enrollmentGeneration: 1,
      deviceKeyId: isFriend ? `${friend.subject}-device` : 'first-device',
      visibility,
      nonce: crypto.randomUUID(),
      issuedAt: s.time(),
      expiresAt: s.time() + 60_000,
    });
  };
  const setVisibility = (person: { fetch: typeof friend.fetch }, hostId: string, visibility: string, csrf = true) =>
    person.fetch(`/api/networks/${team}/hosts/${hostId}/visibility`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-po-csrf': '1' } : {}) },
      body: JSON.stringify({ visibility, authorization: authorization(hostId, visibility, person) }),
    });
  expect((await setVisibility(friend, 'friend-hub', 'member', false)).status).toBe(403);
  expect((await setVisibility(friend, 'friend-hub', 'org')).status).toBe(403);
  expect((await setVisibility(friend, 'owner-hub', 'member')).status).toBe(404);
  expect((await setVisibility(friend, 'friend-hub', 'everyone')).status).toBe(400);
  expect((await setVisibility(outsider, 'friend-hub', 'member')).status).toBe(403);
  const put = (proof?: unknown) =>
    owner.fetch(`/api/networks/${team}/hosts/owner-hub/visibility`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
      body: JSON.stringify({ visibility: 'org', authorization: proof }),
    });
  // Account authority alone, another device, altered fields, stale generation and replay all fail closed.
  expect((await put()).status).toBe(403);
  expect((await put(authorization('owner-hub', 'org', friend))).status).toBe(403);
  expect((await put(authorization('owner-hub', 'member'))).status).toBe(403);
  const stale = authorization('owner-hub', 'org');
  stale.payload.enrollmentGeneration = 2;
  expect((await put(signEnvelope(s.keys.privateKey, 'po/host-visibility/v1', stale.payload))).status).toBe(403);
  await s.home.database.run('UPDATE identity_hub SET deviceKeyId=NULL WHERE hostId=?', 'owner-hub');
  expect((await put(authorization('owner-hub', 'org'))).status).toBe(403);
  await s.home.database.run('UPDATE identity_hub SET deviceKeyId=? WHERE hostId=?', 'first-device', 'owner-hub');
  const expired = authorization('owner-hub', 'org');
  expired.payload.issuedAt -= 60_000;
  expired.payload.expiresAt -= 60_000;
  expect((await put(signEnvelope(s.keys.privateKey, 'po/host-visibility/v1', expired.payload))).status).toBe(403);
  await s.home.database.run('UPDATE identity_device SET revoked=1 WHERE id=?', 'first-device');
  expect((await put(authorization('owner-hub', 'org'))).status).toBe(403);
  await s.home.database.run('UPDATE identity_device SET revoked=0 WHERE id=?', 'first-device');
  const once = authorization('owner-hub', 'org');
  expect((await put(once)).status).toBe(200);
  expect((await put(once)).status).toBe(403);
  const shared = await setVisibility(owner, 'owner-hub', 'org');
  expect(shared.status, await shared.clone().text()).toBe(200);
  expect(await shared.json()).toMatchObject({ hostId: 'owner-hub', visibility: 'org', setBy: s.subject });
  expect((await visible(friend)).ids).toEqual(['friend-hub', 'legacy-hub', 'owner-hub']);
  const role = (value: string) =>
    s.home.database.run(
      'UPDATE member SET role = ? WHERE userId = ? AND organizationId = ?',
      value,
      friend.subject,
      team,
    );
  await role('admin');
  expect((await setVisibility(friend, 'friend-hub', 'org')).status).toBe(200);
  expect((await visible(owner)).ids).toContain('friend-hub');
  await role('member');
  expect((await setVisibility(friend, 'friend-hub', 'member')).status).toBe(200);
  expect((await visible(owner)).ids).not.toContain('friend-hub');
  // Visibility never touches the signed roster.
  expect((await s.home.networkRoster(s.subject, team)).payload.hosts).toEqual(signedRoster.payload.hosts);
});

it('hides other members private hosts from member roster reads while host proofs read the full signed roster', async () => {
  const s = await setup();
  expect((await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }))).status).toBe(200);
  const { team, friend } = await teamWithFriend(s);
  const owner = ownerClient(s);
  const hostEntry = (hostId: string, subject: string, deviceKeyId: string, keys: typeof s.keys, voter = false) =>
    signEnvelope(keys.privateKey, 'po/roster/v1', {
      hostId,
      networkId: team,
      owner: { issuer, subject },
      publicKey: s.hostKey,
      endpoints: [`wss://${hostId}.example`],
      voter,
      deviceKeyId,
      issuedAt: s.time(),
      expiresAt: s.time() + 3600_000,
    });
  await s.home.registerRosterHost(s.subject, team, hostEntry('owner-hub', s.subject, 'first-device', s.keys, true));
  await s.home.registerRosterHost(s.subject, team, hostEntry('owner-old', s.subject, 'first-device', s.keys));
  await s.home.registerRosterHost(s.subject, team, hostEntry('shared-hub', s.subject, 'first-device', s.keys));
  expect((await friend.auth('devices/enroll', friend.proof('enroll', { publicKey: friend.publicKey }))).status).toBe(
    200,
  );
  await s.home.registerRosterHost(
    friend.subject,
    team,
    hostEntry('friend-hub', friend.subject, `${friend.subject}-device`, friend.keys),
  );
  await s.home.database.run(
    'INSERT INTO identity_hub (hostId,subject,publicKey,deviceKeyId) VALUES (?,?,?,?)',
    'shared-hub',
    s.subject,
    s.hostKey,
    'first-device',
  );
  expect(
    (
      await owner.fetch(`/api/networks/${team}/hosts/shared-hub/visibility`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'x-po-csrf': '1' },
        body: JSON.stringify({
          visibility: 'org',
          authorization: signEnvelope(s.keys.privateKey, 'po/host-visibility/v1', {
            issuer,
            subject: s.subject,
            networkId: team,
            hostId: 'shared-hub',
            enrollmentGeneration: 1,
            deviceKeyId: 'first-device',
            visibility: 'org',
            nonce: crypto.randomUUID(),
            issuedAt: s.time(),
            expiresAt: s.time() + 60_000,
          }),
        }),
      })
    ).status,
  ).toBe(200);
  const earlier = await s.home.networkRoster(s.subject, team);
  const change = async (hostId: string, kind: { kind: 'evict' } | { kind: 'voter'; voter: boolean }) => {
    const epoch = (await s.home.networkRoster(s.subject, team)).payload.epoch;
    await s.home.registerRosterChange(
      s.subject,
      team,
      signEnvelope(s.keys.privateKey, 'po/roster/v1', {
        networkId: team,
        hostId,
        epoch: epoch + 1,
        signerKeyId: 'first-device',
        change: kind,
        issuedAt: s.time(),
        expiresAt: s.time() + 3600_000,
      }),
    );
  };
  await change('owner-hub', { kind: 'voter', voter: true });
  await change('owner-old', { kind: 'evict' });
  // A term change at the current epoch names the hidden voter host.
  const epoch = (await s.home.networkRoster(s.subject, team)).payload.epoch;
  await s.home.database.run(
    'INSERT INTO identity_roster_change VALUES (?,?,?)',
    team,
    epoch,
    JSON.stringify(
      signEnvelope(s.host.privateKey, 'po/roster/v1', {
        networkId: team,
        hostId: 'owner-hub',
        epoch,
        signerKeyId: 'owner-hub',
        change: { kind: 'term', term: 1 },
        issuedAt: s.time(),
        expiresAt: s.time() + 3600_000,
      }),
    ),
  );
  const full = await s.home.networkRoster(s.subject, team);
  const kinds = (roster: typeof full) =>
    roster.payload.changes.map((entry) => [entry.payload.hostId, entry.payload.change.kind]);
  expect(kinds(full)).toEqual([
    ['owner-hub', 'voter'],
    ['owner-old', 'evict'],
    ['owner-hub', 'term'],
  ]);
  const memberRead = async (person: { fetch: typeof friend.fetch }) => {
    const response = await person.fetch(`/api/networks/${team}/roster`);
    expect(response.status, await response.clone().text()).toBe(200);
    const text = await response.text();
    return { text, view: JSON.parse(text) as typeof full };
  };
  const { text, view } = await memberRead(friend);
  expect(view.payload.hosts.map((entry) => entry.payload.hostId)).toEqual(['friend-hub', 'shared-hub']);
  // Entries keep their signed bytes; the hidden host's endpoint and voter history never leave.
  expect(view.payload.hosts[1]).toEqual(full.payload.hosts.find((entry) => entry.payload.hostId === 'shared-hub'));
  expect(text).not.toContain('owner-hub');
  expect(kinds(view)).toEqual([['owner-old', 'evict']]);
  expect(view.payload.epoch).toBe(full.payload.epoch);
  expect(view).not.toHaveProperty('signature');
  // The owner sees their own private hosts.
  expect((await memberRead(owner)).view.payload.hosts.map((entry) => entry.payload.hostId)).toEqual([
    'owner-hub',
    'shared-hub',
  ]);
  // A member view never applies as C6 state, so it cannot make a host drop entries.
  const trust = {
    issuerPublicKey: s.home.rosterIssuerPublicKey(),
    pinnedDevice: (_host: string, person: { subject: string }) =>
      person.subject === s.subject ? s.publicKey : friend.publicKey,
  };
  const state = applyRoster(initialRosterState(team), earlier, trust, s.time())!;
  const hostIds = state.hosts.map((host) => host.hostId);
  expect(hostIds).toEqual(['friend-hub', 'owner-hub', 'owner-old', 'shared-hub']);
  expect(applyRoster(state, view, trust, s.time())).toBeUndefined();
  expect(applyRoster(state, { ...view, signature: full.signature }, trust, s.time())).toBeUndefined();
  expect(state.hosts.map((host) => host.hostId)).toEqual(hostIds);
  expect(applyRoster(state, full, trust, s.time())?.hosts.map((host) => host.hostId)).toEqual([
    'friend-hub',
    'owner-hub',
    'shared-hub',
  ]);

  // A host proof reads the full issuer-signed snapshot.
  const path = `/api/networks/${team}/roster`;
  const proof = signEnvelope(s.host.privateKey, 'po/host-request/v1', {
    networkId: team,
    hostId: 'owner-hub',
    destination: issuer,
    method: 'GET',
    path,
    nonce: crypto.randomUUID(),
    issuedAt: s.time(),
    expiresAt: s.time() + 60_000,
  });
  const hostRead = await s.home.fetch(
    new Request(`${issuer}${path}`, { headers: { 'x-po-roster-proof': JSON.stringify(proof) } }),
  );
  expect(hostRead.status, await hostRead.clone().text()).toBe(200);
  const hostView = (await hostRead.json()) as typeof full;
  expect(hostView.payload.hosts.map((entry) => entry.payload.hostId)).toEqual([
    'friend-hub',
    'owner-hub',
    'shared-hub',
  ]);
  expect(kinds(hostView)).toEqual(kinds(full));
  expect(verifyEnvelope(s.home.rosterIssuerPublicKey(), 'po/roster/v1', hostView, s.time())).toBe(true);
});

it('stores global settings per membership with hash-checked writes for cookie and device-token callers', async () => {
  const s = await setup();
  const { team, friend, outsider } = await teamWithFriend(s);
  let memberId = '';
  const path = (org: string, expectedHash?: string) =>
    `/api/account/settings?org=${encodeURIComponent(org)}${expectedHash === undefined ? '' : `&expectedHash=${encodeURIComponent(expectedHash)}&expectedMemberId=${memberId}`}`;
  const put = (
    person: { fetch: typeof friend.fetch },
    yaml: string,
    expectedHash?: string,
    headers: Record<string, string> = { 'x-po-csrf': '1' },
  ) =>
    person.fetch(path(team, expectedHash), {
      method: 'PUT',
      headers: { 'content-type': 'text/yaml', ...headers },
      body: yaml,
    });
  expect(await (await friend.fetch('/api/auth/account-status')).json()).toMatchObject({ signedIn: true, issuer });
  const unsignedStatus = await s.home.fetch(new Request(`${issuer}/api/auth/account-status`));
  expect(unsignedStatus.status).toBe(401);
  expect(await unsignedStatus.json()).toEqual({ signedIn: false });
  const offOriginStatus = await friend.fetch('/api/auth/account-status', {
    headers: { origin: 'https://other-host.example' },
  });
  expect(offOriginStatus.status).toBe(403);
  const offOrigin = await s.home.fetch(
    new Request(`${issuer}${path(team, 'untrusted')}`, {
      method: 'PUT',
      headers: { origin: 'https://other-host.example', 'content-type': 'text/yaml' },
      body: 'subagents: {}',
    }),
  );
  expect(offOrigin.status).toBe(403);
  const noSession = await s.home.fetch(
    new Request(`${issuer}${path(team, 'untrusted')}`, {
      method: 'PUT',
      headers: { 'x-po-csrf': '1' },
      body: 'subagents: {}',
    }),
  );
  expect(noSession.status).toBe(401);
  const initial = (await (await friend.fetch(path(team))).json()) as { yaml: string; hash: string; memberId: string };
  memberId = initial.memberId;
  expect(initial).toMatchObject({ yaml: '', updatedAt: null });
  expect((await put(friend, 'subagents:\n  model: a\n')).status).toBe(428);
  expect((await put(friend, 'subagents:\n  model: a\n', initial.hash, {})).status).toBe(403);
  expect(
    (
      await friend.fetch(`${path(team, initial.hash)}wrong`, {
        method: 'PUT',
        headers: { 'x-po-csrf': '1' },
        body: 'subagents: {}',
      })
    ).status,
  ).toBe(409);
  const written = await put(friend, 'subagents:\n  model: a\n', initial.hash);
  expect(written.status, await written.clone().text()).toBe(200);
  const { hash } = (await written.json()) as { hash: string };
  expect(hash).not.toBe(initial.hash);
  expect((await put(friend, 'subagents:\n  model: b\n', initial.hash)).status).toBe(409);
  expect((await put(friend, 'x'.repeat(16_385), hash)).status).toBe(413);
  // Only portable keys reach the global tier; machine-local keys stay in each host's own config.
  const machineLocal = await put(friend, 'editor:\n  command: code\n', hash);
  expect(machineLocal.status).toBe(400);
  expect(await machineLocal.text()).toContain('editor.command');
  expect((await put(friend, '- not a mapping\n', hash)).status).toBe(400);
  // A value a host would drop or cut is refused, so a save never silently changes what the member typed.
  for (const [yaml, key] of [
    [`person:\n  name: ${'n'.repeat(81)}\n`, 'person.name'],
    ['person:\n  role: 3\n', 'person.role'],
    ['person:\n  nickname: Ada\n', 'person.nickname'],
    ['person: Ada\n', 'person'],
    ['voice:\n  language: [en]\n', 'voice.language'],
  ]) {
    const refused = await put(friend, yaml!, hash);
    expect(refused.status, yaml).toBe(400);
    expect(await refused.text()).toContain(key!);
  }
  expect((await put(friend, 'modes: false', hash)).status).toBe(400);
  expect(await (await friend.fetch(path(team))).json()).toMatchObject({ yaml: 'subagents:\n  model: a\n', hash });
  // Settings belong to one membership: the owner's document in the same org is separate.
  expect(await (await ownerClient(s).fetch(path(team))).json()).toMatchObject({ yaml: '' });
  // And the same member's document in another org is separate too.
  expect(await (await friend.fetch(path(await s.home.personalOrg(friend.subject)))).json()).toMatchObject({ yaml: '' });
  expect((await outsider.fetch(path(team))).status).toBe(403);
  expect((await put(outsider, 'subagents:\n  model: x\n', initial.hash)).status).toBe(403);
  expect((await friend.fetch(path('bad org'))).status).toBe(400);

  expect((await friend.auth('devices/enroll', friend.proof('enroll', { publicKey: friend.publicKey }))).status).toBe(
    200,
  );
  const minted = await friend.auth('identity-token', friend.proof('mint', { org: team }));
  expect(minted.status, await minted.clone().text()).toBe(200);
  const { token } = (await minted.json()) as { token: string };
  const bearer = (target: string, init: RequestInit = {}) =>
    s.home.fetch(new Request(`${issuer}${target}`, { ...init, headers: { authorization: `Bearer ${token}` } }));
  expect(await (await bearer(path(team))).json()).toMatchObject({ yaml: 'subagents:\n  model: a\n' });
  const tokenWrite = await bearer(path(team, hash), { method: 'PUT', body: 'subagents:\n  model: c\n' });
  expect(tokenWrite.status, await tokenWrite.clone().text()).toBe(200);
  // A token for one org never reads another org's settings.
  expect((await bearer(path(await s.home.personalOrg(friend.subject)))).status).toBe(401);

  await s.home.database.run('DELETE FROM member WHERE organizationId = ? AND userId = ?', team, friend.subject);
  expect(
    await s.home.database.get('SELECT count(*) AS n FROM member_settings WHERE subject = ?', friend.subject),
  ).toEqual({ n: 0 });
  expect((await friend.fetch(path(team))).status).toBe(403);
});

it('stores one checked avatar per membership, served privately and dropped when the member leaves', async () => {
  const s = await setup();
  const { team, friend, outsider } = await teamWithFriend(s);
  const path = (org = team) => `/api/account/avatar?org=${encodeURIComponent(org)}`;
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const put = (person: { fetch: typeof friend.fetch }, body: Uint8Array, type = 'image/png', csrf = true) =>
    person.fetch(path(), {
      method: 'PUT',
      headers: { 'content-type': type, ...(csrf ? { 'x-po-csrf': '1' } : {}) },
      body: new Blob([Uint8Array.from(body)]),
    });
  expect((await friend.fetch(path())).status).toBe(404);
  expect((await put(friend, png, 'image/png', false)).status).toBe(403);
  // The bytes decide the type: a PNG labelled JPEG, and a script labelled PNG, are both refused.
  expect((await put(friend, png, 'image/jpeg')).status).toBe(415);
  expect((await put(friend, new TextEncoder().encode('<svg onload=alert(1)>'))).status).toBe(415);
  expect((await put(friend, new Uint8Array(262_145))).status).toBe(413);
  const saved = await put(friend, png);
  expect(saved.status, await saved.clone().text()).toBe(200);
  const read = await friend.fetch(path());
  expect(read.status).toBe(200);
  expect(read.headers.get('content-type')).toBe('image/png');
  expect(read.headers.get('cache-control')).toBe('private, no-store');
  expect(read.headers.get('x-content-type-options')).toBe('nosniff');
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(png);
  // Another member of the same org has their own, empty slot; an outsider is refused.
  expect((await ownerClient(s).fetch(path())).status).toBe(404);
  expect((await outsider.fetch(path())).status).toBe(403);
  expect((await friend.fetch(path(await s.home.personalOrg(friend.subject)))).status).toBe(404);
  const removed = await friend.fetch(path(), { method: 'DELETE', headers: { 'x-po-csrf': '1' } });
  expect(removed.status).toBe(204);
  expect((await friend.fetch(path())).status).toBe(404);
  expect((await put(friend, png)).status).toBe(200);
  await s.home.database.run('DELETE FROM member WHERE organizationId = ? AND userId = ?', team, friend.subject);
  expect(
    await s.home.database.get('SELECT count(*) AS n FROM member_avatar WHERE subject = ?', friend.subject),
  ).toEqual({ n: 0 });
  expect((await friend.fetch(path())).status).toBe(403);
});

describe('exact Calendar host-pair grants', () => {
  async function pairSetup(enrolled: string[]) {
    const s = await setup();
    const org = await s.home.personalOrg(s.subject);
    await s.request('devices/enroll', s.proof('enroll', { publicKey: s.publicKey }));
    for (const hostId of enrolled)
      await s.home.registerRosterHost(
        s.subject,
        org,
        signEnvelope(s.keys.privateKey, 'po/roster/v1', {
          networkId: org,
          hostId,
          owner: { issuer, subject: s.subject },
          publicKey: s.hostKey,
          deviceKeyId: 'first-device',
          voter: false,
          endpoints: [],
          issuedAt: s.time(),
          expiresAt: s.time() + 3600_000,
        }),
      );
    const mint = (overrides: Record<string, unknown> = {}) => {
      const grant = signEnvelope(s.keys.privateKey, 'po/grant/v1', {
        issuer,
        subject: s.subject,
        deviceKeyId: 'first-device',
        grantId: crypto.randomUUID(),
        networkId: org,
        workspaceId: '',
        callingHostId: 'host-a',
        targetHostId: 'host-b',
        operations: ['calendar.host-pair.list', 'calendar.host-pair.get'],
        constraints: { package: '@agimon-ai/po-calendar', scope: 'host-pair' },
        notBefore: s.time(),
        issuedAt: s.time(),
        expiresAt: s.time() + 3600_000,
        redelegable: false as const,
        ...overrides,
      });
      return s.request('delegated-token', s.proof('delegate', { org, grant }, s.host));
    };
    return { s, org, mint };
  }

  it('mints for the exact pair with both endpoints enrolled under the owner', async () => {
    const { mint } = await pairSetup(['host-a', 'host-b']);
    expect((await mint()).status).toBe(200);
  });

  it.each([
    ['missing target', ['host-a'], {}],
    ['missing caller', ['host-b'], {}],
    ['other operation', ['host-a', 'host-b'], { operations: ['calendar.list'] }],
    ['non-array operations', ['host-a', 'host-b'], { operations: 'calendar.host-pair.list' }],
    ['missing constraints', ['host-a', 'host-b'], { constraints: null }],
    [
      'extra constraint',
      ['host-a', 'host-b'],
      {
        constraints: {
          package: '@agimon-ai/po-calendar',
          scope: 'host-pair',
          x: 1,
        },
      },
    ],
    ['other package', ['host-a', 'host-b'], { constraints: { package: 'other', scope: 'host-pair' } }],
    ['same host', ['host-a', 'host-b'], { targetHostId: 'host-a' }],
    ['redelegable', ['host-a', 'host-b'], { redelegable: true }],
  ])('refuses %s', async (_name, enrolled, overrides) => {
    const { mint } = await pairSetup(enrolled);
    expect((await mint(overrides)).status).toBe(403);
  });

  it.each(['before mint', 'before token release'])('refuses a teammate-owned endpoint %s', async (when) => {
    const { s, org, mint } = await pairSetup(['host-a', 'host-b']);
    await s.home.database.run(
      'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
      'mate-member',
      org,
      'mate',
      'member',
      s.time(),
    );
    const changeOwner = "UPDATE identity_roster_host SET subject='mate' WHERE hostId='host-b'";
    if (when === 'before mint') await s.home.database.run(changeOwner);
    else {
      // The proof is consumed after the initial check. Change the roster there to exercise the final recheck.
      await s.home.database.run(
        `CREATE TRIGGER change_pair_owner AFTER INSERT ON identity_nonce BEGIN ${changeOwner}; END`,
      );
    }
    const response = await mint();
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'Calendar pair endpoints must share the owner' });
  });

  it('keeps empty workspace refused for ordinary grants', async () => {
    const { mint } = await pairSetup(['host-a', 'host-b']);
    expect((await mint({ constraints: {}, operations: ['calendar.list'] })).status).toBe(403);
  });
});

it('edits only the signed-in membership person block with a full-document hash and a separate avatar', async () => {
  const s = await setup();
  const { team, friend, outsider } = await teamWithFriend(s);
  const path = `/api/account/profile?org=${team}`;
  const first = await (await friend.fetch(path)).json();
  expect(first).toMatchObject({ personMissing: true, name: '', source: 'account' });
  const other = await (await ownerClient(s).fetch(path)).json();
  expect(other.id).not.toBe(first.id);
  const foreignOrg = await s.home.personalOrg(friend.subject);
  const sameMemberOtherOrg = await (await friend.fetch(`/api/account/profile?org=${foreignOrg}`)).json();
  expect(sameMemberOtherOrg.id).not.toBe(first.id);
  const yaml = '# preserve my formatting\nweb: { template: test } # keep this\nvoice:\n  language: en\n';
  const settings = `/api/account/settings?org=${team}`;
  const saved = await friend.fetch(`${settings}&expectedHash=${first.hash}&expectedMemberId=${first.id}`, {
    method: 'PUT',
    headers: { 'x-po-csrf': '1' },
    body: yaml,
  });
  const { hash } = await saved.json();
  const body = {
    name: 'Ada',
    role: 'Builder',
    objective: '',
    aboutMe: '',
    expectedProfileId: first.id,
    expectedRevision: 1,
    expectedHash: hash,
  };
  const put = (value: unknown, csrf = true, route = path) =>
    friend.fetch(route, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', ...(csrf ? { 'x-po-csrf': '1' } : {}) },
      body: JSON.stringify(value),
    });
  expect((await put(body, false)).status).toBe(403);
  expect((await put({ ...body, expectedHash: first.hash })).status).toBe(409);
  expect((await put({ ...body, expectedProfileId: other.id })).status).toBe(409);
  expect((await outsider.fetch(path)).status).toBe(403);
  const written = await put(body);
  expect(written.status, await written.clone().text()).toBe(200);
  const profile = await written.json();
  expect(profile).toMatchObject({ name: 'Ada', role: 'Builder', personMissing: false });
  const document = await (await friend.fetch(settings)).json();
  expect(document.yaml.startsWith(yaml)).toBe(true);
  expect((await put(body)).status).toBe(409);
  const avatar = 'data:image/png;base64,iVBORw0KGgo=';
  const updated = await put(
    { expectedProfileId: first.id, expectedHash: profile.hash, expectedRevision: 1, avatar },
    true,
    `/api/account/profile/avatar?org=${team}`,
  );
  expect(updated.status, await updated.clone().text()).toBe(200);
  expect(await updated.json()).toMatchObject({ avatar, hash: profile.hash });
  expect(await (await friend.fetch(path)).json()).toMatchObject({ avatar, name: 'Ada' });
  expect(await (await ownerClient(s).fetch(path)).json()).not.toHaveProperty('avatar');
  expect(await (await friend.fetch(settings)).json()).toEqual(document);
  const image = await friend.fetch(`/api/account/avatar?org=${team}`);
  expect(image.headers.get('cache-control')).toBe('private, no-store');
  expect((await put({ ...body, expectedHash: profile.hash, name: 'A'.repeat(81) })).status).toBe(400);
});

it('pins placement, retires leases atomically and waits for every ACK across restart', async () => {
  const revoke = vi.fn(async (id: string) => {
    if (id === 'slow') throw new Error('offline');
  });
  const s = await setup(true, 0, revoke);
  const { subject } = s;
  const org = await s.home.personalOrg(subject, 'weur');
  expect(await s.home.orgLocationHint('missing', 'me')).toBeNull();
  expect(await s.home.memberAuthState(subject, org, 'enam')).toEqual({
    role: 'owner',
    locationHint: 'weur',
    incarnation: 1,
    roleRevision: 1,
    orgRevocationEpoch: 0,
  });
  const lease = { subject, org, incarnation: 1, roleRevision: 1, sessionObjectId: 'fast' };
  expect(await s.home.acquireDeliveryLease(lease)).toEqual({ leaseTtlMs: 5000, expiresAt: s.time() + 6000 });
  s.advance(20);
  await s.home.acquireDeliveryLease({ ...lease, sessionObjectId: 'slow' });
  await s.home.database.run("UPDATE member SET role='member' WHERE organizationId=?", org);
  expect(await s.home.renewDeliveryLease(lease)).toBeNull();
  expect(await s.home.memberAuthState(subject, org)).toMatchObject({
    incarnation: 2,
    roleRevision: 2,
    orgRevocationEpoch: 1,
  });
  const barrier = () => s.home.database.get('SELECT state,max_lease_expires_at FROM revocation_barriers');
  await s.home.drainOutbox();
  expect(revoke).toHaveBeenCalledTimes(2);
  expect(await barrier()).toEqual({ state: 'draining', max_lease_expires_at: s.time() + 6000 });
  await s.restart();
  revoke.mockResolvedValue(undefined);
  s.advance(1000);
  await s.home.drainOutbox();
  expect(revoke).toHaveBeenCalledTimes(3);
  expect(await barrier()).toMatchObject({ state: 'effective' });
  expect(await s.home.orgLocationHint(org, 'me')).toBe('weur');
});

it('removal blocks old leases through rejoin and becomes effective exactly at issuer expiry without ACK', async () => {
  const s = await setup();
  const { home, subject } = s;
  const org = await home.personalOrg(subject, 'invalid');
  expect(await home.orgLocationHint(org)).toBe('wnam');
  const lease = { org, subject, incarnation: 1, roleRevision: 1, sessionObjectId: 'offline' };
  await home.acquireDeliveryLease(lease);
  await home.database.run('DELETE FROM member WHERE organizationId=?', org);
  expect(await home.memberAuthState(subject, org)).toBeNull();
  expect(await home.database.get('SELECT epoch FROM identity_revocation WHERE subject=?', subject)).toEqual({
    epoch: 1,
  });
  await home.database.run(
    "INSERT INTO member(id,organizationId,userId,role,createdAt) VALUES ('new',?,?,'owner',?)",
    org,
    subject,
    s.time(),
  );
  expect(await home.renewDeliveryLease(lease)).toBeNull();
  expect(await home.memberAuthState(subject, org)).toMatchObject({
    incarnation: 2,
    roleRevision: 2,
    orgRevocationEpoch: 1,
  });
  s.advance(5999);
  await home.drainOutbox();
  expect(await home.database.get('SELECT state FROM revocation_barriers')).toEqual({ state: 'draining' });
  s.advance(1);
  await home.drainOutbox();
  expect(await home.database.get('SELECT state FROM revocation_barriers')).toEqual({ state: 'effective' });
});

it('preserves named coordinator intent and targets only the exact allocation across retries', async () => {
  const s = await setup(true);
  const orgId = await s.home.personalOrg(s.subject);
  const other = await s.home.allocateWorkspace(s.subject, orgId, { name: 'other' });
  const intent = { name: 'Home', coordinatorHome: true };
  const first = await s.home.allocateWorkspace(s.subject, orgId, intent);
  expect(first.created).toBe(true);
  const input = { orgId, workspaceId: first.workspaceId, jobId: first.provisioningJobId };
  const deliver = vi
    .fn(async (_allocation: IdentityWorkspaceAllocation) => {})
    .mockRejectedValueOnce(new Error('transient'));
  await s.restart(deliver);
  await expect(s.home.materializeWorkspaceAllocation({ ...input, orgId: 'foreign' })).rejects.toMatchObject({
    status: 409,
  });
  await expect(
    s.home.materializeWorkspaceAllocation({ ...input, jobId: other.provisioningJobId }),
  ).rejects.toMatchObject({ status: 409 });
  await s.home.database.run("UPDATE identity_outbox SET kind='purge' WHERE id=?", input.jobId!);
  await expect(s.home.materializeWorkspaceAllocation(input)).rejects.toMatchObject({ status: 409 });
  await s.home.database.run(
    "UPDATE identity_outbox SET kind='materialize-workspace',payload=json_set(payload,'$.name','wrong') WHERE id=?",
    input.jobId!,
  );
  await expect(s.home.materializeWorkspaceAllocation(input)).rejects.toMatchObject({ status: 409 });
  await s.home.database.run(
    "UPDATE identity_outbox SET payload=json_set(payload,'$.name','Home') WHERE id=?",
    input.jobId!,
  );
  expect(deliver).not.toHaveBeenCalled();
  await expect(s.home.materializeWorkspaceAllocation(input)).rejects.toThrow('transient');
  expect(await s.home.allocateWorkspace(s.subject, orgId, intent)).toEqual({ ...first, created: false });
  await s.home.materializeWorkspaceAllocation(input);
  await s.home.materializeWorkspaceAllocation(input);
  expect(deliver).toHaveBeenCalledTimes(2);
  const expectedAllocation = {
    orgId,
    workspaceId: first.workspaceId,
    ...intent,
    starter: { issuer, subject: s.subject, org: orgId, incarnation: 1 },
  };
  expect(deliver).toHaveBeenNthCalledWith(1, expectedAllocation);
  expect(deliver).toHaveBeenNthCalledWith(2, expectedAllocation);
  expect(await s.home.allocateWorkspace(s.subject, orgId, intent)).toEqual({
    orgId,
    workspaceId: first.workspaceId,
    created: false,
  });
  expect(await s.home.listProvisioningOutbox()).toEqual([
    {
      id: other.provisioningJobId,
      kind: 'materialize-workspace',
      payload: { orgId, workspaceId: other.workspaceId, name: 'other' },
    },
  ]);
});
it('limits due retries and overdue reports independently and preserves the purge SLA', async () => {
  const s = await setup();
  const due = s.time() - 1;
  for (let i = 0; i < 51; i++)
    await s.home.database.run(
      "INSERT INTO identity_outbox(id,kind,payload,due_at) VALUES (?,'purge',?,?)",
      String(i),
      String(i),
      due,
    );
  expect(await s.home.overduePurges(s.time())).toHaveLength(50);
  s.purge.mockRejectedValueOnce(new Error('secret'));
  expect(await s.home.drainOutbox()).toEqual({ pending: 2, failed: ['0'] });
  expect(s.purge).toHaveBeenCalledTimes(50);
  expect(
    await s.home.database.get("SELECT attempts,due_at,last_error,next_attempt_at FROM identity_outbox WHERE id='0'"),
  ).toEqual({ attempts: 1, due_at: due, last_error: 'delivery-failed', next_attempt_at: s.time() + 1000 });
  expect(await s.home.drainOutbox()).toEqual({ pending: 1, failed: [] });
  s.advance(1000);
  expect(await s.home.drainOutbox()).toEqual({ pending: 0, failed: [] });
});

it('upgrades a populated v16 outbox without resetting attempts, deadlines or workspace allocation', async () => {
  const s = await setup(true);
  const allocation = await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace');
  const [item] = await s.home.listProvisioningOutbox();
  await s.home.database.exec(removeV17);
  await s.home.database.run('UPDATE identity_registry_migrations SET version=16');
  await s.home.database.run('UPDATE identity_outbox SET attempts=7,due_at=1234');
  const deliver = vi.fn(async (_allocation: IdentityWorkspaceAllocation) => {});
  await s.restart(deliver);
  expect(await s.home.database.get('SELECT attempts,due_at,next_attempt_at,last_error FROM identity_outbox')).toEqual({
    attempts: 7,
    due_at: 1234,
    next_attempt_at: 0,
    last_error: null,
  });
  await s.home.materializeWorkspaceAllocation({ ...allocation, jobId: item.id });
  expect(deliver).toHaveBeenCalledWith(allocation);
  expect(await s.home.listProvisioningOutbox()).toEqual([]);
  expect(await s.home.ensurePersonalOrg(s.subject, 'cloud-workspace')).toEqual(allocation);
});

it('reserves the last durable workspace slot once and accepts existing allocations at capacity', async () => {
  const { home, subject } = await setup();
  const personal = await home.ensurePersonalOrg(subject, 'cloud-workspace');
  const { orgId } = personal;
  const intent = { name: 'Home', coordinatorHome: true };
  const coordinator = await home.allocateWorkspace(subject, orgId, intent);
  for (let i = 2; i < 99; i++) await home.allocateWorkspace(subject, orgId);
  const results = await Promise.allSettled([
    home.allocateWorkspace(subject, orgId),
    home.allocateWorkspace(subject, orgId),
  ]);
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  expect(results).toContainEqual({ status: 'rejected', reason: expect.objectContaining({ status: 429 }) });
  expect(await home.ensurePersonalOrg(subject, 'cloud-workspace')).toEqual(personal);
  expect(await home.allocateWorkspace(subject, orgId, intent)).toEqual({ ...coordinator, created: false });
  expect(await home.listOrgWorkspaces(subject, orgId)).toHaveLength(100);
  expect(await home.listProvisioningOutbox()).toHaveLength(100);
});

async function startSSO(sso?: IdentityHomeConfig['sso']) {
  const home = await createIdentityHome(
    { issuer, jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789', filename: ':memory:', sso },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1, open: (file) => openNodeSqliteDatabase(file) },
      email: { send: vi.fn() },
    },
  );
  homes.push(home);
  return home.fetch(
    new Request(issuer + '/api/auth/sign-in/sso', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'company', callbackURL: issuer }),
    }),
  );
}

it('keeps the SSO route without adding a default provider when unconfigured', async () => {
  const response = await startSSO();
  expect(response.status).toBe(404);
  expect(await response.json()).toMatchObject({ message: 'No provider found for the issuer' });
});

it('starts SSO with the issuer-configured OIDC provider', async () => {
  const idp = 'https://id.example.com';
  const response = await startSSO({
    defaultSSO: [
      {
        providerId: 'company',
        domain: 'example.com',
        oidcConfig: {
          issuer: idp,
          clientId: 'po-test',
          clientSecret: 'test-only-client-secret',
          pkce: true,
          discoveryEndpoint: idp + '/.well-known/openid-configuration',
          authorizationEndpoint: idp + '/authorize',
          tokenEndpoint: idp + '/token',
          userInfoEndpoint: idp + '/userinfo',
          jwksEndpoint: idp + '/jwks',
        },
      },
    ],
  });
  expect(response.status).toBe(200);
  const { url } = (await response.json()) as { url: string };
  expect(url).not.toContain('test-only-client-secret');
  const redirect = new URL(url);
  expect(redirect.origin + redirect.pathname).toBe(idp + '/authorize');
  expect(redirect.searchParams.get('client_id')).toBe('po-test');
  expect(redirect.searchParams.get('code_challenge_method')).toBe('S256');
});
