import {
  federationEnrollmentGeneration,
  type FederationEnvelope,
  type FederationRoster,
  type FederationRosterHost,
  type FederationRosterChange,
} from '@agimon-ai/po-core';
import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-persist/sqlite';
import {
  attestationBytes,
  federationEnvelopeFields,
  type FederationValidity,
  type SignedFederationEnvelope,
} from '@agimon-ai/po-web-security';
import { verifyEnvelope, type WebSecurityCryptoService } from '@agimon-ai/po-web-security/deviceProof';
import { symmetricEncrypt, symmetricDecrypt } from 'better-auth/crypto';
import { Base64Url } from 'effect/encoding';
import { exportPKCS8, generateKeyPair, importPKCS8 } from 'jose';

import { RosterRefusal } from '../../dataTypes/identityHomeErrors';

export const ROSTER_PROOF_HEADER = 'x-po-roster-proof';
type HostEntry = SignedFederationEnvelope<FederationRosterHost, 'po/roster/v1'>;
type ChangeEntry = SignedFederationEnvelope<FederationRosterChange, 'po/roster/v1'>;

/** Issuer enrollment checks supplement, but never replace, independent hub pin verification. */
export async function createIssuerRoster(
  database: SqliteDatabase,
  issuer: string,
  wrap: string,
  now: () => number,
  membership: (tx: SqliteExecutor, subject: string, network: string) => Promise<string>,
  webSecurityCrypto: WebSecurityCryptoService,
) {
  const encoded = await database.transaction(async (tx) => {
    const held = await tx.get<{ ciphertext: string }>('SELECT ciphertext FROM identity_roster_key WHERE id = 1');
    if (held) return held.ciphertext;
    const pair = await generateKeyPair('ES256', { extractable: true });
    const ciphertext = await symmetricEncrypt({
      key: wrap,
      data: await exportPKCS8(pair.privateKey),
    });
    await tx.run('INSERT INTO identity_roster_key VALUES (1, ?)', ciphertext);
    return ciphertext;
  });
  // ponytail: roster key rotation requires re-pinning every hub. Upgrade: signed key-transition records.
  const pem = await symmetricDecrypt({ key: wrap, data: encoded });
  const key = await importPKCS8(pem, 'ES256', { extractable: true });
  const jwk = await crypto.subtle.exportKey('jwk', key);
  if (jwk instanceof ArrayBuffer) throw new TypeError('Expected a JWK roster key');
  const { kty, crv, x, y } = jwk;
  const verifier = await crypto.subtle.importKey(
    'jwk',
    { kty, crv, x, y },
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['verify'],
  );
  const spki = await crypto.subtle.exportKey('spki', verifier);
  if (!(spki instanceof ArrayBuffer)) throw new TypeError('Expected a binary SPKI roster key');
  const publicKey = Base64Url.encode(new Uint8Array(spki));

  async function signRoster<T extends FederationValidity, Tag extends 'po/roster/v1' | 'po/hub-removal-receipt/v1'>(
    tag: Tag,
    payload: T,
  ): Promise<SignedFederationEnvelope<T, Tag>> {
    const bytes = attestationBytes(tag, federationEnvelopeFields(payload));
    const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, bytes);
    return { tag, payload, signature: Base64Url.encode(new Uint8Array(signature)) };
  }

  async function currentEpoch(tx: SqliteExecutor, network: string) {
    await tx.run('INSERT INTO identity_roster_epoch VALUES (?, 1) ON CONFLICT(networkId) DO NOTHING', network);
    return (await tx.get<{ epoch: number }>('SELECT epoch FROM identity_roster_epoch WHERE networkId = ?', network))!
      .epoch;
  }
  async function hostKeyInTransaction(tx: SqliteExecutor, network: string, hostId: string) {
    const row = await tx.get<{ entry: string }>(
      'SELECT h.entry FROM identity_roster_host h JOIN member m ON m.organizationId = h.networkId AND m.userId = h.subject WHERE h.networkId = ? AND h.hostId = ? AND h.evicted = 0',
      network,
      hostId,
    );
    if (!row) return undefined;
    const entry = JSON.parse(row.entry) as HostEntry;
    return entry.payload.publicKey;
  }
  async function hostRemovedInTransaction(
    tx: SqliteExecutor,
    network: string,
    hostId: string,
    enrollmentGeneration?: number,
  ) {
    const generation = federationEnrollmentGeneration(enrollmentGeneration);
    if (!generation) return true;
    return !!(
      (await tx.get('SELECT networkId FROM identity_deleted_org WHERE networkId=?', network)) ||
      (await tx.get(
        'SELECT hostId FROM identity_hub WHERE hostId=? AND (revoked=1 OR enrollmentGeneration!=?)',
        hostId,
        generation,
      )) ||
      (await tx.get(
        'SELECT h.hostId FROM identity_roster_host h LEFT JOIN member m ON m.organizationId=h.networkId AND m.userId=h.subject WHERE h.networkId=? AND h.hostId=? AND (h.evicted=1 OR m.id IS NULL OR h.enrollmentGeneration!=?)',
        network,
        hostId,
        generation,
      ))
    );
  }
  async function snapshot(
    tx: SqliteExecutor,
    network: string,
    reader?: { subject: string },
  ): Promise<SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>> {
    const rows = await tx.all<{
      deletedAt: number | null;
      epoch: number | null;
      genesis: string | null;
      person: number;
      userId: string | null;
      role: 'owner' | 'admin' | 'member';
    }>(
      `WITH scope(networkId) AS (VALUES (?))
       SELECT d.deletedAt,e.epoch,EXISTS(SELECT 1 FROM user WHERE id=?) AS person,m.userId,m.role,
         CASE WHEN g.hostId IS NOT NULL THEN json_object('hostId',g.hostId,'publicKey',g.publicKey,
           'enrollmentGeneration',g.enrollmentGeneration,'epoch',g.epoch) END AS genesis
       FROM scope LEFT JOIN identity_deleted_org d USING(networkId)
       LEFT JOIN identity_roster_epoch e USING(networkId)
       LEFT JOIN identity_roster_genesis g USING(networkId)
       LEFT JOIN member m ON m.organizationId=scope.networkId ORDER BY m.userId`,
      network,
      reader?.subject ?? null,
    );
    const { deletedAt, person, epoch: storedEpoch } = rows[0]!;
    const members = rows.flatMap(({ userId, role }) => (userId === null ? [] : [{ userId, role }]));
    if (reader && deletedAt === null) {
      const member = members.find((m) => m.userId === reader.subject);
      if (!person || !member || !['owner', 'admin', 'member'].includes(member.role))
        await membership(tx, reader.subject, network);
    }
    const epoch = storedEpoch ?? (await currentEpoch(tx, network));
    const genesis = rows[0]!.genesis ? (JSON.parse(rows[0]!.genesis) as FederationRoster['genesis']) : undefined;
    // A change consumes a unique network epoch. Seek just the newest vote per active host.
    // Unary + removes TEXT affinity so SQLite can seek the JSON expression index.
    const entries = await tx.all<{ subject: string | null; host: string | null; change: string | null }>(
      `SELECT h.subject,h.entry AS host,h.hostId,(
         SELECT json_array(v.epoch,v.rowid,v.entry) FROM identity_roster_change v
         WHERE v.networkId=h.networkId AND json_extract(v.entry,'$.payload.hostId')=+h.hostId
           AND json_extract(v.entry,'$.payload.change.kind')='voter' ORDER BY v.epoch DESC LIMIT 1
       ) AS change FROM identity_roster_host h WHERE h.networkId=? AND h.evicted=0
       UNION ALL SELECT NULL,NULL,NULL,json_array(epoch,rowid,entry) FROM identity_roster_change
         WHERE networkId=? AND json_extract(entry,'$.payload.change.kind')='evict'
       UNION ALL SELECT NULL,NULL,NULL,json_array(epoch,rowid,entry) FROM identity_roster_change
         WHERE networkId=? AND epoch=? AND json_extract(entry,'$.payload.change.kind')='term'
       ORDER BY hostId`,
      network,
      network,
      network,
      epoch,
    );
    const subjects = new Set(members.map((m) => m.userId));
    const hosts = entries.flatMap((r) =>
      r.host !== null && r.subject !== null && subjects.has(r.subject) ? [JSON.parse(r.host) as HostEntry] : [],
    );
    const changes = entries.flatMap((r) =>
      r.change === null ? [] : [JSON.parse(r.change) as [number, number, string]],
    );
    changes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

    return signRoster('po/roster/v1', {
      networkId: network,
      ...(deletedAt !== null ? { deletedAt } : genesis ? { genesis: { ...genesis } } : {}),
      epoch,
      members: members.map((m) => ({ principal: { issuer, subject: m.userId }, role: m.role })),
      hosts,
      changes: deletedAt !== null ? [] : changes.map((c) => JSON.parse(c[2]) as ChangeEntry),
      issuedAt: now(),
      expiresAt: now() + 24 * 60 * 60_000,
    });
  }
  async function networkRoster(subject: string, network: string) {
    return database.transaction((tx) => snapshot(tx, network, { subject }));
  }
  async function registerRosterHost(subject: string, network: string, input: unknown, cloud = false) {
    const entry = input as HostEntry;
    const p = entry?.payload;
    if (
      !p ||
      entry.tag !== 'po/roster/v1' ||
      typeof entry.signature !== 'string' ||
      !entry.signature ||
      p.networkId !== network ||
      p.owner?.issuer !== issuer ||
      p.owner?.subject !== subject ||
      typeof p.hostId !== 'string' ||
      !p.hostId ||
      typeof p.publicKey !== 'string' ||
      !p.publicKey ||
      typeof p.deviceKeyId !== 'string' ||
      !p.deviceKeyId ||
      (!cloud && p.deviceKeyId === 'issuer-roster') ||
      !federationEnrollmentGeneration(p.enrollmentGeneration) ||
      typeof p.voter !== 'boolean' ||
      !Array.isArray(p.endpoints) ||
      !p.endpoints.every((e) => typeof e === 'string') ||
      !Number.isSafeInteger(p.issuedAt) ||
      !Number.isSafeInteger(p.expiresAt) ||
      p.issuedAt > now() + 30_000 ||
      p.expiresAt <= p.issuedAt
    )
      throw new RosterRefusal({ status: 400, message: 'Invalid host entry' });
    return database.transaction(async (tx) => {
      await membership(tx, subject, network);
      if (await tx.get('SELECT networkId FROM identity_deleted_org WHERE networkId=?', network))
        throw new RosterRefusal({ status: 410, message: 'Organization deleted' });
      if (!cloud) {
        const device = await tx.get<{ publicKey: string }>(
          'SELECT publicKey FROM identity_device WHERE id=? AND subject=? AND revoked=0 AND (organizationId IS NULL OR organizationId=?)',
          p.deviceKeyId,
          subject,
          network,
        );
        if (
          !device ||
          !verifyEnvelope(
            device.publicKey,
            'po/roster/v1',
            entry,
            Math.min(now(), p.expiresAt - 30_000 - 1),
            webSecurityCrypto,
          )
        )
          throw new RosterRefusal({ status: 400, message: 'Invalid host signature' });
      }
      const held = await tx.get<{ subject: string; evicted: number; entry: string; enrollmentGeneration: number }>(
        'SELECT subject, evicted, entry, enrollmentGeneration FROM identity_roster_host WHERE networkId = ? AND hostId = ?',
        network,
        p.hostId,
      );
      if (held && !held.evicted) {
        const old = (JSON.parse(held.entry) as HostEntry).payload;
        if ((old.deviceKeyId === 'issuer-roster') !== cloud)
          throw new RosterRefusal({ status: 409, message: 'Host enrollment unavailable' });
        if (cloud && old.publicKey === p.publicKey && JSON.stringify(old.endpoints) === JSON.stringify(p.endpoints))
          return snapshot(tx, network);
      }
      const claimed = await tx.get<{
        subject: string;
        deviceKeyId: string | null;
        publicKey: string;
        revoked: number;
        enrollmentGeneration: number;
      }>(
        'SELECT subject,deviceKeyId,publicKey,revoked,enrollmentGeneration FROM identity_hub WHERE hostId=?',
        p.hostId,
      );
      const generation = federationEnrollmentGeneration(p.enrollmentGeneration);
      if (
        (held &&
          (held.subject !== subject ||
            generation < held.enrollmentGeneration ||
            (held.evicted && (!claimed || claimed.revoked || generation <= held.enrollmentGeneration)))) ||
        (claimed ? claimed.revoked || claimed.enrollmentGeneration !== generation : generation !== 1)
      )
        throw new RosterRefusal({ status: 409, message: 'Host enrollment unavailable' });
      if (
        claimed &&
        (claimed.subject !== subject || (claimed.publicKey !== p.publicKey && claimed.deviceKeyId !== p.deviceKeyId))
      )
        throw new RosterRefusal({ status: 403, message: 'Pinned owner device required' });
      if (claimed) await tx.run('UPDATE identity_hub SET publicKey=? WHERE hostId=?', p.publicKey, p.hostId);
      await currentEpoch(tx, network);
      await tx.run('UPDATE identity_roster_epoch SET epoch = epoch + 1 WHERE networkId = ?', network);
      await tx.run(
        'INSERT INTO identity_roster_host (networkId,hostId,subject,entry,enrollmentGeneration) VALUES (?,?,?,?,?) ON CONFLICT(networkId,hostId) DO UPDATE SET entry=excluded.entry,enrollmentGeneration=excluded.enrollmentGeneration,evicted=0,changedEpoch=NULL',
        network,
        p.hostId,
        subject,
        JSON.stringify(entry),
        generation,
      );
      if (p.voter)
        await tx.run(
          `INSERT INTO identity_roster_genesis(networkId,hostId,publicKey,enrollmentGeneration,epoch)
           SELECT networkId,?,?,?,epoch FROM identity_genesis_pending JOIN identity_roster_epoch USING(networkId) WHERE networkId=?`,
          p.hostId,
          p.publicKey,
          generation,
          network,
        );
      // D9: a newly registered member host starts private. Hosts with no row (registered before
      // visibility existed, or the org's cloud host) read as org-visible.
      if (!held && !cloud)
        await tx.run(
          "INSERT INTO host_visibility (org, hostId, visibility, setBy, updatedAt) VALUES (?, ?, 'member', ?, ?) ON CONFLICT(org, hostId) DO NOTHING",
          network,
          p.hostId,
          subject,
          now(),
        );
      return snapshot(tx, network);
    });
  }
  async function registerRosterChange(subject: string, network: string, input: unknown) {
    return database.transaction((tx) => changeInTransaction(tx, subject, network, input));
  }
  async function changeInTransaction(tx: SqliteExecutor, subject: string, network: string, input: unknown) {
    const entry = input as ChangeEntry;
    const p = entry?.payload;
    if (
      !p ||
      entry.tag !== 'po/roster/v1' ||
      typeof entry.signature !== 'string' ||
      !entry.signature ||
      p.networkId !== network ||
      typeof p.hostId !== 'string' ||
      typeof p.signerKeyId !== 'string' ||
      !p.signerKeyId ||
      !Number.isSafeInteger(p.epoch) ||
      !Number.isSafeInteger(p.issuedAt) ||
      !Number.isSafeInteger(p.expiresAt) ||
      p.issuedAt > now() + 30_000 ||
      p.expiresAt <= p.issuedAt ||
      !p.change ||
      !(
        p.change.kind === 'evict' ||
        (p.change.kind === 'voter' && typeof p.change.voter === 'boolean') ||
        (p.change.kind === 'term' && Number.isSafeInteger(p.change.term) && p.change.term > 0)
      )
    )
      throw new RosterRefusal({ status: 400, message: 'Invalid roster change' });
    const role = await membership(tx, subject, network);

    const host = await tx.get<{ entry: string }>(
      'SELECT h.entry FROM identity_roster_host h JOIN member m ON m.organizationId=h.networkId AND m.userId=h.subject WHERE h.networkId=? AND h.hostId=? AND h.evicted=0',
      network,
      p.hostId,
    );
    if (!host) throw new RosterRefusal({ status: 404, message: 'Host unavailable' });
    if (
      !federationEnrollmentGeneration(p.enrollmentGeneration) ||
      federationEnrollmentGeneration(p.enrollmentGeneration) !==
        federationEnrollmentGeneration((JSON.parse(host.entry) as HostEntry).payload.enrollmentGeneration)
    )
      throw new RosterRefusal({ status: 409, message: 'Enrollment generation changed' });
    const ownEviction =
      p.change.kind === 'evict' && (JSON.parse(host.entry) as HostEntry).payload.owner.subject === subject;
    if (!ownEviction && role !== 'owner' && role !== 'admin')
      throw new RosterRefusal({ status: 403, message: 'Owner or admin required' });
    if (p.change.kind === 'term') {
      const stored = (JSON.parse(host.entry) as HostEntry).payload;
      if (
        p.signerKeyId !== p.hostId ||
        !stored.voter ||
        !verifyEnvelope(stored.publicKey, 'po/roster/v1', entry, now(), webSecurityCrypto)
      )
        throw new RosterRefusal({ status: 400, message: 'Invalid term signature' });
    } else {
      const device = await tx.get<{ publicKey: string }>(
        "SELECT d.publicKey FROM identity_device d JOIN member m ON m.userId=d.subject AND m.organizationId=? WHERE d.id=? AND d.revoked=0 AND (d.organizationId IS NULL OR d.organizationId=?) AND (m.role='owner' OR (?=1 AND d.subject=?))",
        network,
        p.signerKeyId,
        network,
        ownEviction ? 1 : 0,
        subject,
      );
      if (
        !device ||
        !verifyEnvelope(
          device.publicKey,
          'po/roster/v1',
          entry,
          Math.min(now(), p.expiresAt - 30_000 - 1),
          webSecurityCrypto,
        )
      )
        throw new RosterRefusal({ status: 400, message: 'Invalid owner signature' });
    }
    const epoch = await currentEpoch(tx, network);
    if (p.epoch !== epoch + 1) throw new RosterRefusal({ status: 409, message: 'Change must name next epoch' });
    await tx.run('UPDATE identity_roster_epoch SET epoch = epoch + 1 WHERE networkId = ?', network);
    await tx.run('INSERT INTO identity_roster_change VALUES (?,?,?)', network, p.epoch, JSON.stringify(entry));
    if (p.change.kind === 'evict')
      await tx.run(
        'UPDATE identity_roster_host SET evicted = 1, changedEpoch = ? WHERE networkId = ? AND hostId = ?',
        p.epoch,
        network,
        p.hostId,
      );
    return snapshot(tx, network);
  }
  async function removeHub(subject: string, input: unknown) {
    const removal = input as FederationEnvelope<'po/hub-removal/v1'>;
    const p = removal?.payload;
    if (
      !p ||
      p.issuer !== issuer ||
      p.subject !== subject ||
      typeof p.hostId !== 'string' ||
      !p.hostId ||
      !federationEnrollmentGeneration(p.enrollmentGeneration) ||
      typeof p.nonce !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce) ||
      !Array.isArray(p.changes)
    )
      throw new RosterRefusal({ status: 400, message: 'Invalid hub removal' });
    return database.transaction(async (tx) => {
      const device = await tx.get<{ publicKey: string }>(
        'SELECT publicKey FROM identity_device WHERE id=? AND subject=? AND revoked=0 AND organizationId IS NULL',
        p.deviceKeyId,
        subject,
      );
      if (!device || !verifyEnvelope(device.publicKey, 'po/hub-removal/v1', removal, now(), webSecurityCrypto))
        throw new RosterRefusal({ status: 403, message: 'Owner-device signature required' });
      const host = await tx.get<{ subject: string; publicKey: string; revoked: number; enrollmentGeneration: number }>(
        'SELECT subject,publicKey,revoked,enrollmentGeneration FROM identity_hub WHERE hostId=?',
        p.hostId,
      );
      const generation = federationEnrollmentGeneration(p.enrollmentGeneration);
      if (
        !host ||
        host.revoked ||
        host.subject !== subject ||
        host.publicKey !== p.hostPublicKey ||
        host.enrollmentGeneration !== generation
      )
        throw new RosterRefusal({ status: 409, message: 'Hub enrollment changed' });
      const enrollments = await tx.all<{ networkId: string; entry: string }>(
        'SELECT networkId,entry FROM identity_roster_host WHERE hostId=? AND evicted=0',
        p.hostId,
      );
      if (
        p.changes.length !== enrollments.length ||
        new Set(p.changes.map((entry) => entry.payload?.networkId)).size !== enrollments.length
      )
        throw new RosterRefusal({ status: 409, message: 'Every current enrollment must be named' });
      let voter = false;
      for (const enrollment of enrollments) {
        const stored = (JSON.parse(enrollment.entry) as HostEntry).payload;
        const change = p.changes.find((entry) => entry.payload?.networkId === enrollment.networkId);
        if (
          !change ||
          change.payload.hostId !== p.hostId ||
          change.payload.signerKeyId !== p.deviceKeyId ||
          change.payload.change?.kind !== 'evict' ||
          federationEnrollmentGeneration(change.payload.enrollmentGeneration) !== generation ||
          federationEnrollmentGeneration(stored.enrollmentGeneration) !== generation
        )
          throw new RosterRefusal({ status: 409, message: 'Enrollment eviction required' });
        await changeInTransaction(tx, subject, enrollment.networkId, change);
        voter ||= stored.voter;
      }
      await tx.run('UPDATE identity_hub SET revoked=1 WHERE hostId=?', p.hostId);
      await tx.run('DELETE FROM identity_hub_network WHERE hostId=?', p.hostId);
      const receipt = await signRoster('po/hub-removal-receipt/v1', {
        removal,
        removedAt: now(),
        voterChange: voter ? ('pending-quorum' as const) : ('not-required' as const),
        issuedAt: now(),
        expiresAt: now() + 24 * 60 * 60_000,
      });
      await tx.run(
        'INSERT INTO identity_hub_removal VALUES (?,?,?,?,?,?)',
        p.hostId,
        generation,
        p.hostPublicKey,
        subject,
        now(),
        JSON.stringify(receipt),
      );
      return receipt;
    });
  }
  async function removalReceiptFromHost(request: Request) {
    let proof: SignedFederationEnvelope<
      {
        hostId: string;
        enrollmentGeneration?: number;
        destination: string;
        method: string;
        path: string;
        nonce: string;
        issuedAt: number;
        expiresAt: number;
      },
      'po/host-request/v1'
    >;
    try {
      const text = request.headers.get(ROSTER_PROOF_HEADER) ?? '';
      if (text.length > 16_384) throw new Error('Too large');
      proof = JSON.parse(text);
    } catch (cause) {
      throw new RosterRefusal({ status: 401, message: 'Host proof required', cause });
    }
    return database.transaction(async (tx) => {
      const p = proof?.payload;
      const generation = federationEnrollmentGeneration(p?.enrollmentGeneration);
      const row =
        p &&
        generation &&
        (await tx.get<{ publicKey: string; receipt: string }>(
          'SELECT publicKey,receipt FROM identity_hub_removal WHERE hostId=? AND enrollmentGeneration=?',
          p.hostId,
          generation,
        ));
      if (
        !row ||
        p.destination !== issuer ||
        p.method !== request.method ||
        p.path !== new URL(request.url).pathname ||
        typeof p.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce) ||
        !verifyEnvelope(row.publicKey, 'po/host-request/v1', proof, now(), webSecurityCrypto)
      )
        throw new RosterRefusal({ status: 401, message: 'Invalid historical host proof' });
      if (await tx.get('SELECT nonce FROM identity_host_nonce WHERE hostId=? AND nonce=?', p.hostId, p.nonce))
        throw new RosterRefusal({ status: 401, message: 'Host proof replay' });
      await tx.run('DELETE FROM identity_host_nonce WHERE expiresAt<?', now() - 30_000);
      await tx.run('INSERT INTO identity_host_nonce VALUES (?,?,?)', p.hostId, p.nonce, p.expiresAt);
      return JSON.parse(row.receipt) as FederationEnvelope<'po/hub-removal-receipt/v1'>;
    });
  }
  async function registerCloudRosterHost(
    subject: string,
    network: string,
    host: { hostId: string; publicKey: string; endpoints?: string[] },
  ) {
    // The deployment supplies a single public origin, never a request URL.
    const origin = host.endpoints?.[0];
    if (
      !Array.isArray(host.endpoints) ||
      host.endpoints.length !== 1 ||
      typeof origin !== 'string' ||
      !origin.startsWith('https://') ||
      !URL.canParse(origin) ||
      new URL(origin).origin !== origin
    )
      throw new RosterRefusal({ status: 400, message: 'Invalid Cloud origin' });
    const entry = await signRoster('po/roster/v1', {
      hostId: host.hostId,
      networkId: network,
      owner: { issuer, subject },
      publicKey: host.publicKey,
      endpoints: [origin],
      voter: true,
      deviceKeyId: 'issuer-roster',
      issuedAt: now(),
      expiresAt: now() + 365 * 24 * 60 * 60_000,
    });
    return registerRosterHost(subject, network, entry, true);
  }
  async function rosterPins(subject: string, network: string) {
    return database.transaction(async (tx) => {
      await membership(tx, subject, network);
      const hosts = await tx.all<{ hostId: string; subject: string; entry: string }>(
        'SELECT h.hostId,h.subject,h.entry FROM identity_roster_host h JOIN member m ON m.organizationId=h.networkId AND m.userId=h.subject WHERE h.networkId=? AND h.evicted=0',
        network,
      );
      const result: { hostId: string; issuer: string; subject: string; keyId: string; publicKey: string }[] = [];
      for (const host of hosts) {
        const p = (JSON.parse(host.entry) as HostEntry).payload;
        if (p.deviceKeyId === 'issuer-roster')
          result.push({ hostId: host.hostId, issuer, subject: host.subject, keyId: p.deviceKeyId, publicKey });
        // Cloud trust ceiling: issuer enrollment, not independent local hub pins.
        const devices = await tx.all<{ id: string; subject: string; publicKey: string }>(
          'SELECT d.id,d.subject,d.publicKey FROM identity_device d JOIN member m ON m.userId=d.subject AND m.organizationId=? WHERE d.revoked=0 AND (d.organizationId IS NULL OR d.organizationId=?)',
          network,
          network,
        );
        for (const d of devices)
          result.push({ hostId: host.hostId, issuer, subject: d.subject, keyId: d.id, publicKey: d.publicKey });
      }
      return result;
    });
  }
  async function rosterFromHost(request: Request, network: string) {
    let proof;
    try {
      const text = request.headers.get(ROSTER_PROOF_HEADER) ?? '';
      if (text.length > 16_384) throw new Error('Too large');
      proof = JSON.parse(text) as SignedFederationEnvelope<
        {
          networkId: string;
          hostId: string;
          destination: string;
          method: string;
          path: string;
          nonce: string;
          issuedAt: number;
          expiresAt: number;
        },
        'po/host-request/v1'
      >;
    } catch (cause) {
      throw new RosterRefusal({ status: 401, message: 'Host proof required', cause });
    }
    return database.transaction(async (tx) => {
      const p = proof.payload;
      const deleted = await tx.get('SELECT networkId FROM identity_deleted_org WHERE networkId=?', network);
      const historical =
        deleted && p
          ? await tx.get<{ entry: string }>(
              'SELECT entry FROM identity_roster_host WHERE networkId=? AND hostId=?',
              network,
              p.hostId,
            )
          : undefined;
      const hostKey =
        p &&
        (historical
          ? (JSON.parse(historical.entry) as HostEntry).payload.publicKey
          : await hostKeyInTransaction(tx, network, p.hostId));
      if (
        !hostKey ||
        p.networkId !== network ||
        p.destination !== issuer ||
        p.method !== request.method ||
        p.path !== new URL(request.url).pathname ||
        typeof p.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce) ||
        !verifyEnvelope(hostKey, 'po/host-request/v1', proof, now(), webSecurityCrypto)
      )
        throw new RosterRefusal({ status: 401, message: 'Invalid host proof' });
      if (
        await tx.get(
          'SELECT nonce FROM identity_roster_nonce WHERE networkId=? AND hostId=? AND nonce=?',
          network,
          p.hostId,
          p.nonce,
        )
      )
        throw new RosterRefusal({ status: 401, message: 'Host proof replay' });
      await tx.run('DELETE FROM identity_roster_nonce WHERE expiresAt < ?', now() - 30_000);
      await tx.run('INSERT INTO identity_roster_nonce VALUES (?,?,?,?)', network, p.hostId, p.nonce, p.expiresAt);
      const roster = await snapshot(tx, network);
      if (request.headers.get('x-po-roster-enrollment') !== '1') return roster;
      const { epoch, hosts, changes, issuedAt } = roster.payload;
      // Term changes use host keys, not enrolled device keys.
      const signers = new Set(hosts.map(({ payload }) => payload.deviceKeyId));
      for (const { payload } of changes) if (payload.change.kind !== 'term') signers.add(payload.signerKeyId);
      signers.delete('issuer-roster');
      const devices = await tx.all<{ subject: string; keyId: string; publicKey: string }>(
        `SELECT d.subject,d.id AS keyId,d.publicKey FROM identity_device d
         JOIN member m ON m.userId=d.subject AND m.organizationId=?
         WHERE d.revoked=0 AND (d.organizationId IS NULL OR d.organizationId=?)
           AND d.id IN (SELECT value FROM json_each(?)) ORDER BY d.id`,
        network,
        network,
        JSON.stringify([...signers]),
      );
      const enrollment = await signRoster('po/roster/v1', {
        networkId: network,
        epoch,
        nonce: p.nonce,
        devices: devices.map((device) => ({ issuer, ...device })),
        issuedAt,
        expiresAt: issuedAt + 10 * 60_000,
      });
      return { roster, enrollment };
    });
  }
  return {
    networkRoster,
    registerRosterHost: (subject: string, network: string, input: unknown) =>
      registerRosterHost(subject, network, input),
    registerRosterChange,
    registerCloudRosterHost,
    rosterPins,
    rosterFromHost,
    rosterIssuerPublicKey: () => publicKey,
    hostKey: (network: string, hostId: string) =>
      database.transaction((tx) => hostKeyInTransaction(tx, network, hostId)),
    hostKeyInTransaction,
    hostRemovedInTransaction,
    removeHub,
    removalReceiptFromHost,
  };
}
