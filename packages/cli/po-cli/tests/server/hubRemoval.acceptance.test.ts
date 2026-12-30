import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createIdentityHome } from '@agimon-ai/po-auth-server';
import {
  identityProofFields,
  type FederationEnvelope,
  type FederationRoster,
  type IdentityProof,
} from '@agimon-ai/po-core';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { createNodePlatform, nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { createDefaultHubFederation } from '@agimon-ai/po-remote';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { signEnvelope, verifyEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { afterEach, expect, it } from 'vitest';

import { cliFederationPlatform } from '../../src/builders/server/federation';

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function key() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
}

async function fixture() {
  let clock = Date.now();
  const now = () => clock;
  const issuer = 'http://localhost:3000';
  const hostId = 'offline-hub';
  const device = key();
  const host = key();
  const directory = await mkdtemp(join(tmpdir(), 'po-hub-removal-'));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const sqlite = createNodePlatform().sqlite;
  let code = '';
  const home = await createIdentityHome(
    { issuer, jwtKeyWrap: 'acceptance-only-wrap-secret-0123456789', filename: join(directory, 'identity.sqlite') },
    {
      crypto: nodeWebSecurityCrypto,
      sqlite,
      now,
      email: {
        async send(message) {
          code = /\b\d{6}\b/.exec(message.text)?.[0] ?? message.text;
        },
      },
    },
  );
  cleanup.push(() => home.close());
  let cookie = '';
  const request = (path: string, body?: unknown) =>
    home.fetch(
      new Request(`${issuer}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  expect(
    (await request('/api/auth/email-otp/send-verification-otp', { email: 'owner@example.com', type: 'sign-in' }))
      .status,
  ).toBe(200);
  const signedIn = await request('/api/auth/sign-in/email-otp', {
    email: 'owner@example.com',
    otp: code,
    name: 'Owner',
  });
  expect(signedIn.status).toBe(200);
  const { user } = (await signedIn.json()) as { user: { id: string } };
  cookie = signedIn.headers.get('set-cookie')!.split(';')[0];
  const person = { issuer, subject: user.id };
  const proof: IdentityProof = {
    deviceId: 'device',
    org: '',
    publicKey: device.spki,
    issuedAt: now(),
    expiresAt: now() + 60_000,
    nonce: randomUUID(),
    signature: '',
  };
  proof.signature = sign(
    'sha256',
    attestationBytes('po/identity-mint/v1', identityProofFields(issuer, user.id, 'enroll', proof)),
    { key: device.privateKey, dsaEncoding: 'ieee-p1363' },
  ).toString('base64url');
  expect((await request('/api/auth/devices/enroll', proof)).status).toBe(200);
  const networkId = await home.personalOrg(user.id);
  const claim = (generation: number) =>
    signEnvelope(
      device.privateKey,
      'po/hub-claim/v1',
      {
        ...person,
        hostId,
        hostPublicKey: host.spki,
        deviceKeyId: 'device',
        enrollmentGeneration: generation,
        enrollment: signEnvelope(
          host.privateKey,
          'po/hub-enrollment/v1',
          {
            ...person,
            hostId,
            hostPublicKey: host.spki,
            deviceKeyId: 'device',
            devicePublicKey: device.spki,
            enrollmentGeneration: generation,
            pairingId: randomUUID(),
            pairedAt: now(),
            issuedAt: now(),
            expiresAt: now() + 60_000,
          },
          nodeWebSecurityCrypto,
        ),
        issuedAt: now(),
        expiresAt: now() + 60_000,
      },
      nodeWebSecurityCrypto,
    );
  const originalClaim = claim(1);
  expect((await request('/api/auth/hubs/claim', { claim: originalClaim })).status).toBe(200);
  const entry = signEnvelope(
    device.privateKey,
    'po/roster/v1',
    {
      networkId,
      hostId,
      owner: person,
      publicKey: host.spki,
      deviceKeyId: 'device',
      enrollmentGeneration: 1,
      voter: true,
      endpoints: [],
      issuedAt: now(),
      expiresAt: now() + 3600_000,
    },
    nodeWebSecurityCrypto,
  );
  const roster = await home.registerRosterHost(user.id, networkId, entry);
  const enrollments = await home.database.all<{ networkId: string }>(
    'SELECT networkId FROM identity_roster_host WHERE hostId=? AND evicted=0',
    hostId,
  );
  expect(enrollments).toEqual([{ networkId }]);
  const change = signEnvelope(
    device.privateKey,
    'po/roster/v1',
    {
      networkId,
      hostId,
      epoch: roster.payload.epoch + 1,
      signerKeyId: 'device',
      enrollmentGeneration: 1,
      change: { kind: 'evict' as const },
      issuedAt: now(),
      expiresAt: now() + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  const removal = signEnvelope(
    device.privateKey,
    'po/hub-removal/v1',
    {
      ...person,
      hostId,
      hostPublicKey: host.spki,
      deviceKeyId: 'device',
      enrollmentGeneration: 1,
      nonce: randomUUID(),
      changes: [change],
      issuedAt: now(),
      expiresAt: now() + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  let hubRequests = 0;
  const transport: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    if (new URL(req.url).origin === issuer) return home.fetch(req);
    hubRequests++;
    throw new Error('Hub is offline');
  };
  const removed = await transport(`${issuer}/api/networks/remove-hub`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify(removal),
  });
  expect(removed.status).toBe(200);
  const receipt = (await removed.json()) as FederationEnvelope<'po/hub-removal-receipt/v1'>;
  expect(hubRequests).toBe(0);
  expect(receipt.payload).toMatchObject({ removal, voterChange: 'pending-quorum' });
  expect((await request('/api/networks/remove-hub', removal)).status).toBe(409);
  expect(await home.hostKey(networkId, hostId)).toBeUndefined();
  const metadata = (await (await request('/api/auth/roster-metadata')).json()) as { rosterPublicKey: string };
  expect(
    verifyEnvelope(metadata.rosterPublicKey, 'po/hub-removal-receipt/v1', receipt, now(), nodeWebSecurityCrypto),
  ).toBe(true);
  return {
    now,
    advance: () => {
      clock++;
    },
    directory,
    sqlite,
    home,
    host,
    device,
    person,
    networkId,
    hostId,
    request,
    claim,
    originalClaim,
    entry,
    receipt,
    metadata,
  };
}

it.each(['verified', 'forged', 'missing'] as const)(
  'offline removal through real issuer and returning Node hub: %s receipt',
  async (mode) => {
    const f = await fixture();
    type State = ReturnType<Parameters<typeof createDefaultHubFederation>[0]['store']['read']>;
    let state: State = {
      hostId: f.hostId,
      publicKey: f.host.spki,
      owner: f.person,
      ownerNetworkId: f.networkId,
      enrollmentGeneration: 1,
      issuers: [{ issuer: f.person.issuer, jwks: { keys: [] }, rosterPublicKey: f.metadata.rosterPublicKey }],
      pins: [{ person: f.person, deviceKeyId: 'device', publicKey: f.device.spki, revocationEpoch: 0, source: 'qr' }],
      usedProofs: [],
    };
    let release!: () => void;
    const seeded = new Promise<void>((resolve) => {
      release = resolve;
    });
    let finished!: () => void;
    const synced = new Promise<void>((resolve) => {
      finished = resolve;
    });
    const calls: { path: string; status: number }[] = [];
    const transport: typeof fetch = async (input, init) => {
      const req = new Request(input, init);
      const path = new URL(req.url).pathname;
      if (path.endsWith('/hub-removal-receipt')) {
        await seeded;
        const proof = JSON.parse(req.headers.get('x-po-roster-proof')!) as FederationEnvelope<'po/host-request/v1'>;
        expect(proof.payload).toMatchObject({
          hostId: f.hostId,
          enrollmentGeneration: 1,
          destination: f.person.issuer,
          method: 'GET',
          path,
        });
        expect(verifyEnvelope(f.host.spki, 'po/host-request/v1', proof, f.now(), nodeWebSecurityCrypto)).toBe(true);
        const real = await f.home.fetch(req);
        expect(real.status).toBe(200);
        expect(await real.clone().json()).toEqual(f.receipt);
        calls.push({ path, status: real.status });
        if (mode === 'missing') return new Response(null, { status: 401 });
        if (mode === 'forged') return Response.json({ ...f.receipt, signature: 'forged' });
        return real;
      }
      const response = await f.home.fetch(req);
      calls.push({ path, status: response.status });
      return response;
    };
    const platform = cliFederationPlatform({
      sqlite: f.sqlite,
      fetch: transport,
      now: f.now,
      onNotice: () => finished(),
      hub: { workspaces: () => [], session: () => undefined },
      publicKey: () => f.host.spki,
      attest: (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), { key: f.host.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
          'base64url',
        ),
    });
    const databaseFile = join(f.directory, 'hub.sqlite');
    const hub = createDefaultHubFederation({
      hostCrypto: createNodePlatform().hostCrypto,
      ...platform,
      now: f.now,
      databaseFile,
      store: {
        read: () => state,
        save: (next) => {
          state = next;
          return true;
        },
      },
    });
    cleanup.push(() => hub.close());
    await hub.networkComposition();
    const db = await f.sqlite.open(databaseFile, BACKGROUND_CONTEXT);
    cleanup.push(() => db.close());
    // Existing durable authority and a local application row, not verifier stubs.
    await db.exec('CREATE TABLE local_rows (id TEXT PRIMARY KEY, host TEXT NOT NULL, value TEXT NOT NULL)');
    await db.run('INSERT INTO local_rows VALUES (?,?,?)', 'local', f.hostId, 'keep me');
    const grant = signEnvelope(
      f.device.privateKey,
      'po/grant/v1',
      {
        ...f.person,
        deviceKeyId: 'device',
        grantId: 'existing-grant',
        networkId: f.networkId,
        workspaceId: 'w',
        callingHostId: f.hostId,
        targetHostId: f.hostId,
        callingEnrollmentGeneration: 1,
        targetEnrollmentGeneration: 1,
        operations: ['calendar.list'],
        constraints: {},
        notBefore: f.now(),
        issuedAt: f.now(),
        expiresAt: f.now() + 60_000,
        redelegable: false as const,
      },
      nodeWebSecurityCrypto,
    );
    await db.run('INSERT INTO po_federation_work (work_id,grant_json) VALUES (?,?)', `work`, JSON.stringify(grant));
    await db.run(
      'INSERT INTO po_federation_provider_consents VALUES (?,?,?,?)',
      'w',
      f.hostId,
      'calendar',
      JSON.stringify({ grants: [grant] }),
    );
    expect(await db.get('SELECT count(*) AS n FROM po_federation_work')).toEqual({ n: 1 });
    expect(await db.get('SELECT count(*) AS n FROM po_federation_provider_consents')).toEqual({ n: 1 });
    release();
    await synced;
    expect(calls).toEqual([
      { path: `/api/networks/${encodeURIComponent(f.networkId)}/roster`, status: 401 },
      { path: '/api/networks/hub-removal-receipt', status: 200 },
    ]);
    expect(await db.get('SELECT * FROM local_rows')).toEqual({ id: 'local', host: f.hostId, value: 'keep me' });
    if (mode !== 'verified') {
      expect(state.owner).toEqual(f.person);
      expect(await db.get('SELECT count(*) AS n FROM po_federation_work')).toEqual({ n: 1 });
      expect(await db.get('SELECT count(*) AS n FROM po_federation_provider_consents')).toEqual({ n: 1 });
      return;
    }
    expect(state.owner).toBeUndefined();
    expect(state.ownerNetworkId).toBeUndefined();
    expect(state.pins).toEqual([]);
    expect(state.removedEnrollments).toEqual([{ ...f.person, generation: 1 }]);
    expect(await db.get('SELECT count(*) AS n FROM po_federation_work')).toEqual({ n: 0 });
    expect(await db.get('SELECT count(*) AS n FROM po_federation_provider_consents')).toEqual({ n: 0 });
    expect(await hub.acceptRemovalReceipt(f.receipt)).toBe(false);
    expect((await f.request('/api/auth/hubs/claim', { claim: f.originalClaim })).status).toBe(409);
    await expect(f.home.registerRosterHost(f.person.subject, f.networkId, f.entry)).rejects.toMatchObject({
      status: 409,
    });
    f.advance();
    expect((await f.request('/api/auth/hubs/claim', { claim: f.claim(2) })).status).toBe(200);
    const nextEntry = signEnvelope(
      f.device.privateKey,
      'po/roster/v1',
      {
        ...f.entry.payload,
        enrollmentGeneration: 2,
      },
      nodeWebSecurityCrypto,
    );
    const next = await f.home.registerRosterHost(f.person.subject, f.networkId, nextEntry);
    expect(next.payload.hosts.map((entry: FederationRoster['hosts'][number]) => entry.payload)).toContainEqual(
      expect.objectContaining({ hostId: f.hostId, enrollmentGeneration: 2 }),
    );
    expect(await f.home.hostKey(f.networkId, f.hostId)).toBe(f.host.spki);
    await expect(f.home.registerRosterHost(f.person.subject, f.networkId, f.entry)).rejects.toMatchObject({
      status: 409,
    });
    expect((await f.request('/api/auth/hubs/claim', { claim: f.originalClaim })).status).toBe(409);
  },
);
