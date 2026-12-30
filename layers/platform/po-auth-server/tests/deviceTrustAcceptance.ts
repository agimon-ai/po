import { generateKeyPairSync, sign } from 'node:crypto';

import { identityProofFields, type IdentityProof } from '@agimon-ai/po-core';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import { attestationBytes } from '@agimon-ai/po-web-security';
import {
  createFederationIssuerHttp,
  signEnvelope,
  verifyEnvelope,
  type FederationFeedState,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';

import { createIdentityHome } from '../src/exports';

/** Same recovery protocol on Node and workerd. Only delivery, the scheduler and the clock are fake. */
export async function deviceTrustAcceptance(sqlite: PoSqliteService, webSecurityCrypto: WebSecurityCryptoInput) {
  const issuer = 'http://localhost:3000';
  const config = { issuer, jwtKeyWrap: 'device-trust-test-key-wrap-0123456789', filename: ':memory:' };
  let time = Date.now();
  let otp = '';
  let scheduled: number | undefined;
  let pushes = 0;
  const emails: string[] = [];
  const ports = {
    crypto: webSecurityCrypto,
    sqlite,
    now: () => time,
    email: {
      async send(message: { subject: string; text: string }) {
        otp = /\b\d{6}\b/.exec(message.text)?.[0] ?? message.text;
        emails.push(message.subject);
      },
    },
    scheduleRecovery: async (dueAt: number | undefined) => {
      scheduled = dueAt;
    },
    notifyTrustedDevice: async () => {
      pushes += 1;
    },
  };
  let home = await createIdentityHome(config, ports);
  let cookie = '';
  const request = (path: string, body: unknown) =>
    home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  try {
    await request('email-otp/send-verification-otp', { email: 'recovery@example.com', type: 'sign-in' });
    const signedIn = await request('sign-in/email-otp', { email: 'recovery@example.com', otp, name: 'Person' });
    cookie = signedIn.headers.get('set-cookie')!.split(';')[0];
    const { user } = (await signedIn.json()) as { user: { id: string } };
    const device = (id: string) => {
      const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
      return (action: string, targetDeviceId?: string) => {
        const proof: IdentityProof = {
          deviceId: id,
          publicKey,
          org: '',
          issuedAt: time,
          expiresAt: time + 60_000,
          nonce: crypto.randomUUID(),
          signature: '',
          ...(targetDeviceId ? { targetDeviceId } : {}),
        };
        proof.signature = sign(
          'sha256',
          attestationBytes('po/identity-mint/v1', identityProofFields(issuer, user.id, action, proof)),
          { key: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), dsaEncoding: 'ieee-p1363' },
        ).toString('base64url');
        return proof;
      };
    };
    const envelopeKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const sample = signEnvelope(
      envelopeKeys.privateKey,
      'po/device-approval/v1',
      {
        issuedAt: time,
        expiresAt: time + 60_000,
      },
      webSecurityCrypto,
    );
    const envelopeRoundTrip = verifyEnvelope(
      envelopeKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      'po/device-approval/v1',
      sample,
      time,
      webSecurityCrypto,
    );
    const first = device('first');
    const enroll = await request('devices/enroll', first('enroll'));
    if (!enroll.ok) throw new Error(`Enrollment failed: ${enroll.status}`);
    const { recoveryCode } = (await enroll.json()) as { recoveryCode: string };
    const codeDevice = device('code-device');
    const codeRecovery = (await request('devices/recovery/code', { proof: codeDevice('recover-code'), recoveryCode }))
      .status;
    const waiting = device('waiting');
    const start = await request('devices/recovery/start', { proof: waiting('recover-start') });
    const pending = (await start.json()) as { recoveryId: string; dueAt: number };
    const cancel = (await request('devices/recovery/cancel', { proof: waiting('cancel-recovery', pending.recoveryId) }))
      .status;
    const restarted = await request('devices/recovery/start', { proof: waiting('recover-start') });
    const due = (await restarted.json()) as { dueAt: number };
    // Reconstruct the service from the same durable database, with no in-memory pending timers.
    const database = home.database;
    home = await createIdentityHome(config, {
      ...ports,
      crypto: webSecurityCrypto,
      sqlite: { abiVersion: 1, open: async () => database },
    });
    const restored = scheduled === due.dueAt;
    time = due.dueAt - 1;
    await home.runDueRecovery();
    const early = !!(await home.database.get("SELECT id FROM identity_device WHERE id = 'waiting'"));
    time += 1;
    await home.runDueRecovery();
    const completed = !!(await home.database.get("SELECT id FROM identity_device WHERE id = 'waiting'"));
    const epoch = (
      await home.database.get<{ epoch: number }>('SELECT epoch FROM identity_epoch WHERE subject = ?', user.id)
    )?.epoch;
    return {
      envelopeRoundTrip,
      codeRecovery,
      cancel,
      restored,
      early,
      completed,
      epoch,
      pushes,
      completionEmails: emails.filter((s) => s === 'Po recovery completed').length,
      idle: scheduled === undefined,
    };
  } finally {
    await home.close();
  }
}

/** Host-key lookup protocol shared by Node and DO SQLite. No person cookie on lookup. */
export async function deviceKeyAcceptance(sqlite: PoSqliteService, webSecurityCrypto: WebSecurityCryptoInput) {
  const issuer = 'https://identity.test';
  const config = { issuer, jwtKeyWrap: 'device-key-test-key-wrap-0123456789', filename: ':memory:' };
  const time = Date.now();
  let otp = '';
  const ports = {
    crypto: webSecurityCrypto,
    sqlite,
    now: () => time,
    email: {
      async send(message: { text: string }) {
        otp = /\b\d{6}\b/.exec(message.text)?.[0] ?? message.text;
      },
    },
  };
  let home = await createIdentityHome(config, ports);
  let cookie = '';
  const post = (path: string, body: unknown, person = false) =>
    home.fetch(
      new Request(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(person ? { cookie } : {}) },
        body: JSON.stringify(body),
      }),
    );
  try {
    await post('email-otp/send-verification-otp', { email: 'lookup@example.com', type: 'sign-in' });
    const login = await post('sign-in/email-otp', { email: 'lookup@example.com', otp, name: 'Person' });
    cookie = login.headers.get('set-cookie')!.split(';')[0];
    const { user } = (await login.json()) as { user: { id: string } };
    const org = await home.personalOrg(user.id);
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const deviceProof = (action: string, deviceId = 'first', targetDeviceId?: string) => {
      const proof: IdentityProof = {
        deviceId,
        publicKey,
        org: '',
        issuedAt: time,
        expiresAt: time + 60_000,
        nonce: crypto.randomUUID(),
        signature: '',
        ...(targetDeviceId ? { targetDeviceId } : {}),
      };
      proof.signature = sign(
        'sha256',
        attestationBytes('po/identity-mint/v1', identityProofFields(issuer, user.id, action, proof)),
        { key: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }), dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      return proof;
    };
    const enrolled = await post('devices/enroll', deviceProof('enroll'), true);
    const { recoveryCode } = (await enrolled.json()) as { recoveryCode: string };
    const host = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const hostKey = host.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const hostProof = (keyId = 'first', overrides: object = {}) =>
      signEnvelope(
        host.privateKey,
        'po/host-request/v1',
        {
          issuer,
          hostId: 'hub',
          keyId,
          issuedAt: time,
          expiresAt: time + 60_000,
          nonce: crypto.randomUUID(),
          ...overrides,
        },
        webSecurityCrypto,
      );
    const lookup = (proof = hostProof()) => post('device-key', { proof });
    const refused = async (response: Response) => ({ status: response.status, body: await response.text() });
    const unenrolled = await refused(await lookup());
    const enrollment = signEnvelope(
      host.privateKey,
      'po/hub-enrollment/v1',
      {
        issuer,
        subject: user.id,
        hostId: 'hub',
        hostPublicKey: hostKey,
        deviceKeyId: 'first',
        devicePublicKey: publicKey,
        pairingId: 'qr',
        pairedAt: time,
        issuedAt: time,
        expiresAt: time + 60_000,
      },
      webSecurityCrypto,
    );
    const claim = signEnvelope(
      keys.privateKey,
      'po/hub-claim/v1',
      {
        issuer,
        subject: user.id,
        hostId: 'hub',
        hostPublicKey: hostKey,
        networkId: org,
        deviceKeyId: 'first',
        enrollment,
        issuedAt: time,
        expiresAt: time + 60_000,
      },
      webSecurityCrypto,
    );
    const claimed = (await post('hubs/claim', { claim }, true)).status;
    const expired = await refused(await lookup(hostProof('first', { issuedAt: time - 60_000, expiresAt: time })));
    const wrongIssuer = await refused(await lookup(hostProof('first', { issuer: 'https://elsewhere.test' })));
    const forged = await refused(await lookup({ ...hostProof(), signature: 'forged' }));
    const unknown = await refused(await lookup(hostProof('missing')));
    // A known key outside the hub's org and ownership scope.
    await home.database.run(
      "INSERT INTO identity_device (id,subject,publicKey,jkt) VALUES ('outside','other',?,'other')",
      publicKey,
    );
    const outside = await refused(await lookup(hostProof('outside')));
    const proof = hostProof();
    const accepted = await lookup(proof);
    const value = (await accepted.json()) as Record<string, unknown>;
    const replay = await refused(await lookup(proof));
    const sameNonce = await refused(await lookup(hostProof('missing', { nonce: proof.payload.nonce })));
    const database = home.database;
    home = await createIdentityHome(config, {
      ...ports,
      crypto: webSecurityCrypto,
      sqlite: { abiVersion: 1, open: async () => database },
    });
    const restartReplay = await refused(await lookup(proof));
    // Same-org membership permits lookup; removing membership closes that scope.
    await home.database.run(
      "INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES ('lookup-member',?,'other','member',?)",
      org,
      time,
    );
    const member = (await lookup(hostProof('outside'))).status;
    await home.database.run("DELETE FROM member WHERE id = 'lookup-member'");
    const removed = await refused(await lookup(hostProof('outside')));
    await home.database.run(
      "INSERT INTO organization (id,name,slug,createdAt) VALUES ('second-org','Second','second',?)",
      time,
    );
    await home.database.run(
      "INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES ('second-owner','second-org',?,'owner',?)",
      user.id,
      time,
    );
    await home.database.run(
      "INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES ('second-member','second-org','other','member',?)",
      time,
    );
    const secondClaim = signEnvelope(
      keys.privateKey,
      'po/hub-claim/v1',
      { ...claim.payload, networkId: 'second-org' },
      webSecurityCrypto,
    );
    const multiOrg =
      (await post('hubs/claim', { claim: secondClaim }, true)).status === 200 &&
      (await lookup(hostProof('outside'))).status === 200;
    await home.database.run("DELETE FROM member WHERE id = 'second-owner'");
    const departedOwner = await refused(await lookup(hostProof('outside')));

    await post('devices/revoke', deviceProof('revoke', 'first', 'first'), true);
    const revoked = (await (await lookup()).json()) as { revoked: boolean };
    const recovered = (
      await post('devices/recovery/code', { proof: deviceProof('recover-code', 'recovered'), recoveryCode }, true)
    ).status;
    const epoch = (await (await lookup(hostProof('recovered'))).json()) as {
      revocationEpoch: number;
      trust: string;
      organizationId: string | null;
    };
    let feedState: FederationFeedState = { cursor: 0, records: [] };
    const client = createFederationIssuerHttp({
      fetch: async (input, init) => home.fetch(new Request(input, init)),
      now: () => time,
      issuer: async () => ({ issuer, jwks: { keys: [] } }),
      deviceKeyProof: async (_issuer, keyId) => hostProof(keyId),
      feed: async () => feedState,
      saveFeed: async (_issuer, state) => {
        feedState = state;
      },
    });
    const authority = await client.lookupDevice({ issuer, subject: user.id }, 'recovered');
    const synced = await client.checkAuthority({ issuer, subject: user.id }, 'first', {
      devicePublicKey: publicKey,
      deviceRevoked: false,
      revocationEpoch: 0,
    });
    const adapter =
      authority.devicePublicKey === publicKey &&
      !authority.deviceRevoked &&
      authority.revocationEpoch === 2 &&
      synced.deviceRevoked &&
      synced.revocationEpoch === 2;

    await home.database.run("UPDATE identity_hub SET revoked = 1 WHERE hostId = 'hub'");
    const revokedHost = await refused(await lookup());
    return {
      claimed,
      accepted: accepted.status,
      correctKey:
        value.keyId === 'first' &&
        value.subject === user.id &&
        value.issuer === issuer &&
        value.publicKey === publicKey &&
        value.revoked === false &&
        value.revocationEpoch === 0 &&
        value.trust === 'tofu' &&
        value.organizationId === null &&
        epoch.trust === 'recovered' &&
        epoch.organizationId === null,
      refusals: [
        unenrolled,
        expired,
        wrongIssuer,
        forged,
        unknown,
        outside,
        replay,
        sameNonce,
        restartReplay,
        removed,
        departedOwner,
        revokedHost,
      ],
      member,
      multiOrg,
      adapter,
      revoked: revoked.revoked,
      recovered,
      epoch: epoch.revocationEpoch,
      feed: (await home.fetch(new Request(`${issuer}/api/auth/revocations`))).status,
    };
  } finally {
    await home.close();
  }
}
