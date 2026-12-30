import {
  invalidPortableConfigValues,
  readPersonBlock,
  withPersonBlock,
  PERSON_FIELD_LIMITS,
  nonPortableConfigYaml,
  type FederationEnvelope,
  type FederationRoster,
  type FederationRosterHost,
} from '@agimon-ai/po-core';
import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-persist/sqlite';
import type { SignedFederationEnvelope } from '@agimon-ai/po-web-security';
import { verifyEnvelope, type WebSecurityCryptoService } from '@agimon-ai/po-web-security/deviceProof';
import { Result } from 'effect';
import { Base64, Base64Url, Hex } from 'effect/encoding';

import { GlobalTierRefusal } from '../../dataTypes/identityHomeErrors';

export type HostVisibility = 'org' | 'member';
type HostEntry = SignedFederationEnvelope<FederationRosterHost, 'po/roster/v1'>;
type SignedRoster = SignedFederationEnvelope<FederationRoster, 'po/roster/v1'>;

/**
 * Roster as a member reads it: another member's private hosts are removed, so the issuer's whole-list
 * signature is dropped. Host entries keep their own signed bytes. Without the issuer signature this
 * view can never be applied as C6 state, so a member cannot replay it to make a host drop entries.
 */
export type MemberRosterView = Pick<SignedRoster, 'tag' | 'payload'>;

/** Largest stored global settings document, in UTF-8 bytes. The HTTP body cap is the same. */
export const MEMBER_SETTINGS_MAX_BYTES = 16_384;

/** Largest stored member avatar, in bytes. */
export const MEMBER_AVATAR_MAX_BYTES = 262_144;

async function settingsHash(yaml: string) {
  return Base64Url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(yaml))));
}

/** The image type a file's leading bytes prove; the declared type alone is never trusted. */
function sniffAvatarType(bytes: Uint8Array): string | undefined {
  const starts = (signature: number[], at = 0) => signature.every((byte, index) => bytes[at + index] === byte);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (starts([0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (starts([0x52, 0x49, 0x46, 0x46]) && starts([0x57, 0x45, 0x42, 0x50], 8)) return 'image/webp';
  return undefined;
}

/**
 * Issuer-held global tier: per-membership settings and host visibility. Visibility lives beside the
 * signed C6 host entries and never changes their bytes; it only filters what discovery returns.
 */
export function createGlobalTier(
  database: SqliteDatabase,
  now: () => number,
  membership: (tx: SqliteExecutor, subject: string, org: string) => Promise<string>,
  issuer: string,
  webSecurityCrypto: WebSecurityCryptoService,
  validateMemberSettings?: (content: string) => void,
) {
  async function readMemberSettings(subject: string, org: string) {
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      const row = await tx.get<{
        yaml: string;
        hash: string;
        updatedAt: number;
      }>('SELECT yaml, hash, updatedAt FROM member_settings WHERE org = ? AND subject = ?', org, subject);
      // An unset document reads as empty, so the first write names the hash of ''.
      return row ?? { yaml: '', hash: await settingsHash(''), updatedAt: null };
    });
  }

  async function writeMemberSettings(subject: string, org: string, yaml: string, expectedHash: string) {
    if (new TextEncoder().encode(yaml).byteLength > MEMBER_SETTINGS_MAX_BYTES)
      throw new GlobalTierRefusal({ status: 413, message: 'Settings too large' });
    let rejected: string[];
    let invalid: string[];
    try {
      rejected = nonPortableConfigYaml(yaml);
      invalid = invalidPortableConfigValues(yaml);
    } catch {
      // The parser's message can echo document content; the caller only needs the refusal.
      throw new GlobalTierRefusal({ status: 400, message: 'Invalid settings' });
    }
    // Machine-local keys stay in each host's own config; the global tier carries portable ones only.
    if (rejected.length > 0)
      throw new GlobalTierRefusal({ status: 400, message: `Not portable: ${rejected.join(', ')}` });
    // Hosts would drop or cut these, so the member would see a save succeed and the value silently change.
    if (invalid.length > 0)
      throw new GlobalTierRefusal({ status: 400, message: `Invalid values: ${invalid.join(', ')}` });
    try {
      validateMemberSettings?.(yaml);
    } catch {
      // Config parsers may echo the content. Never return it in an account API error.
      throw new GlobalTierRefusal({ status: 400, message: 'Invalid settings values' });
    }
    const hash = await settingsHash(yaml);
    const empty = await settingsHash('');
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      const current = await tx.get<{ hash: string }>(
        'SELECT hash FROM member_settings WHERE org = ? AND subject = ?',
        org,
        subject,
      );
      if ((current?.hash ?? empty) !== expectedHash)
        throw new GlobalTierRefusal({ status: 409, message: 'Settings changed' });
      const updatedAt = now();
      await tx.run(
        'INSERT INTO member_settings (org, subject, yaml, hash, updatedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org, subject) DO UPDATE SET yaml = excluded.yaml, hash = excluded.hash, updatedAt = excluded.updatedAt',
        org,
        subject,
        yaml,
        hash,
        updatedAt,
      );
      return { hash, updatedAt };
    });
  }

  /** A stable account profile identity includes the membership, never request-selected identity. */
  async function memberProfileId(subject: string, org: string) {
    const bytes = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(JSON.stringify([issuer, org, subject])),
    );
    return `u-${Hex.encode(new Uint8Array(bytes))}`;
  }

  async function readMemberProfile(subject: string, org: string) {
    const document = await readMemberSettings(subject, org);
    const person = readPersonBlock(document.yaml);
    const avatar = await readMemberAvatar(subject, org);
    return {
      id: await memberProfileId(subject, org),
      name: person?.name ?? '',
      role: person?.role ?? '',
      objective: person?.objective ?? '',
      aboutMe: person?.aboutMe ?? '',
      revision: 1,
      hash: document.hash,
      source: 'account' as const,
      personMissing: person === undefined,
      ...(avatar ? { avatar: `data:${avatar.type};base64,${Base64.encode(avatar.bytes)}` } : {}),
    };
  }

  /** A current member of `org` by account profile id, or undefined. Callers authorize the id before asking. */
  async function findMemberProfile(org: string, id: string) {
    // ponytail: hashes each member per lookup. Store the profile id on the membership if teams grow large.
    const members = await database.all<{ userId: string }>('SELECT userId FROM member WHERE organizationId = ?', org);
    for (const { userId } of members)
      if ((await memberProfileId(userId, org)) === id) return readMemberProfile(userId, org);
    return undefined;
  }

  async function checkMemberProfile(subject: string, org: string, body: Record<string, unknown>) {
    if (body.expectedProfileId !== (await memberProfileId(subject, org)))
      throw new GlobalTierRefusal({ status: 409, message: 'Signed-in profile changed' });
    if (typeof body.expectedHash !== 'string')
      throw new GlobalTierRefusal({ status: 428, message: 'expectedHash required' });
    const document = await readMemberSettings(subject, org);
    if (body.expectedHash !== document.hash) throw new GlobalTierRefusal({ status: 409, message: 'Settings changed' });
    return document;
  }

  async function writeMemberProfile(subject: string, org: string, body: Record<string, unknown>) {
    const document = await checkMemberProfile(subject, org, body);
    const person: Record<string, string> = {};
    for (const [field, limit] of Object.entries(PERSON_FIELD_LIMITS)) {
      const value = body[field];
      if (typeof value !== 'string' || value.length > limit)
        throw new GlobalTierRefusal({ status: 400, message: `Invalid values: person.${field}` });
      person[field] = value;
    }
    let yaml: string;
    try {
      yaml = withPersonBlock(document.yaml, person);
    } catch {
      throw new GlobalTierRefusal({
        status: 400,
        message: 'Edit the person block in Global settings for this YAML layout',
      });
    }
    await writeMemberSettings(subject, org, yaml, document.hash);
    return readMemberProfile(subject, org);
  }

  /** The member's own avatar in one org, or undefined when none is set. */
  async function readMemberAvatar(subject: string, org: string) {
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      const row = await tx.get<{ type: string; data: string; updatedAt: number }>(
        'SELECT type, data, updatedAt FROM member_avatar WHERE org = ? AND subject = ?',
        org,
        subject,
      );
      return (
        row && {
          type: row.type,
          bytes: Uint8Array.from(Result.getOrThrow(Base64.decode(row.data))),
          updatedAt: row.updatedAt,
        }
      );
    });
  }

  async function checkAvatarHash(tx: SqliteExecutor, subject: string, org: string, expectedHash?: string) {
    if (expectedHash === undefined) return;
    const row = await tx.get<{ hash: string }>(
      'SELECT hash FROM member_settings WHERE org = ? AND subject = ?',
      org,
      subject,
    );
    if ((row?.hash ?? (await settingsHash(''))) !== expectedHash)
      throw new GlobalTierRefusal({ status: 409, message: 'Settings changed' });
  }

  async function writeMemberAvatar(
    subject: string,
    org: string,
    declaredType: string,
    bytes: Uint8Array,
    expectedHash?: string,
  ) {
    if (bytes.byteLength > MEMBER_AVATAR_MAX_BYTES)
      throw new GlobalTierRefusal({ status: 413, message: 'Avatar too large' });
    const type = sniffAvatarType(bytes);
    if (!type || type !== declaredType)
      throw new GlobalTierRefusal({ status: 415, message: 'Avatar must be a PNG, JPEG or WebP image' });
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      await checkAvatarHash(tx, subject, org, expectedHash);
      const updatedAt = now();
      await tx.run(
        'INSERT INTO member_avatar (org, subject, type, data, updatedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org, subject) DO UPDATE SET type = excluded.type, data = excluded.data, updatedAt = excluded.updatedAt',
        org,
        subject,
        type,
        Base64.encode(bytes),
        updatedAt,
      );
      return { type, updatedAt };
    });
  }

  async function deleteMemberAvatar(subject: string, org: string, expectedHash?: string) {
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      await checkAvatarHash(tx, subject, org, expectedHash);
      await tx.run('DELETE FROM member_avatar WHERE org = ? AND subject = ?', org, subject);
    });
  }

  /** Org-visible hosts plus the caller's own. Hidden hosts are absent, so their endpoints never leave. */
  async function visibleHosts(subject: string, org: string) {
    return database.transaction(async (tx) => {
      await membership(tx, subject, org);
      const rows = await tx.all<{
        entry: string;
        subject: string;
        visibility: HostVisibility;
      }>(
        `SELECT h.entry, h.subject, COALESCE(v.visibility, 'org') AS visibility
         FROM identity_roster_host h
         JOIN member m ON m.organizationId = h.networkId AND m.userId = h.subject
         LEFT JOIN host_visibility v ON v.org = h.networkId AND v.hostId = h.hostId
         WHERE h.networkId = ? AND h.evicted = 0 AND (COALESCE(v.visibility, 'org') = 'org' OR h.subject = ?)
         ORDER BY h.hostId`,
        org,
        subject,
      );
      return {
        networkId: org,
        hosts: rows.map((row) => ({
          entry: JSON.parse(row.entry) as HostEntry,
          visibility: row.visibility,
          owned: row.subject === subject,
        })),
      };
    });
  }

  /**
   * Member-facing roster reads omit hosts another member keeps private, and the voter and term changes
   * that name them. Evictions stay: clients purge a paired host only on an explicit eviction record.
   * Host-proof and voter reads keep the full issuer-signed snapshot.
   */
  async function memberRosterView(subject: string, org: string, snapshot: SignedRoster): Promise<MemberRosterView> {
    const hidden = new Set(
      (
        await database.all<{ hostId: string }>(
          "SELECT v.hostId FROM host_visibility v JOIN identity_roster_host h ON h.networkId = v.org AND h.hostId = v.hostId WHERE v.org = ? AND v.visibility = 'member' AND h.subject != ?",
          org,
          subject,
        )
      ).map((row) => row.hostId),
    );
    const { genesis: _genesis, ...payload } = snapshot.payload;
    return {
      tag: snapshot.tag,
      payload: {
        ...payload,
        hosts: payload.hosts.filter((entry) => !hidden.has(entry.payload.hostId)),
        changes: payload.changes.filter(
          (entry) => entry.payload.change.kind === 'evict' || !hidden.has(entry.payload.hostId),
        ),
      },
    };
  }

  /** Role checks and a one-use authorization from the hub's live pinned owner device are both required. */
  async function setHostVisibility(
    subject: string,
    org: string,
    hostId: string,
    visibility: unknown,
    authorization: unknown,
  ) {
    if (visibility !== 'org' && visibility !== 'member')
      throw new GlobalTierRefusal({ status: 400, message: 'Invalid visibility' });
    return database.transaction(async (tx) => {
      const role = await membership(tx, subject, org);
      const host = await tx.get<{ subject: string }>(
        'SELECT h.subject FROM identity_roster_host h JOIN member m ON m.organizationId = h.networkId AND m.userId = h.subject WHERE h.networkId = ? AND h.hostId = ? AND h.evicted = 0',
        org,
        hostId,
      );
      const manager = role === 'owner' || role === 'admin';
      // Same refusal for a missing host and one the caller may not manage, so ids are not enumerable.
      if (!host || (!manager && host.subject !== subject))
        throw new GlobalTierRefusal({ status: 404, message: 'Host unavailable' });
      if (visibility === 'org' && !manager)
        throw new GlobalTierRefusal({ status: 403, message: 'Owner or admin required' });
      const proof = authorization as FederationEnvelope<'po/host-visibility/v1'> | undefined;
      const p = proof?.payload;
      const device =
        p &&
        typeof p.deviceKeyId === 'string' &&
        (await tx.get<{ publicKey: string; enrollmentGeneration: number }>(
          'SELECT d.publicKey,h.enrollmentGeneration FROM identity_hub h JOIN identity_device d ON d.id=h.deviceKeyId AND d.subject=h.subject WHERE h.hostId=? AND h.subject=? AND h.revoked=0 AND d.revoked=0 AND d.id=? AND (d.organizationId IS NULL OR d.organizationId=?)',
          hostId,
          subject,
          p.deviceKeyId,
          org,
        ));
      if (
        !p ||
        !device ||
        p.issuer !== issuer ||
        p.subject !== subject ||
        p.networkId !== org ||
        p.hostId !== hostId ||
        p.visibility !== visibility ||
        p.enrollmentGeneration !== device.enrollmentGeneration ||
        typeof p.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce) ||
        p.expiresAt - p.issuedAt > 60_000 ||
        !verifyEnvelope(device.publicKey, 'po/host-visibility/v1', proof!, now(), webSecurityCrypto)
      )
        throw new GlobalTierRefusal({ status: 403, message: 'Pinned-device visibility authorization required' });
      if (await tx.get('SELECT nonce FROM identity_nonce WHERE subject=? AND nonce=?', subject, p.nonce))
        throw new GlobalTierRefusal({ status: 403, message: 'Visibility authorization replay' });
      await tx.run('DELETE FROM identity_nonce WHERE expiresAt<?', now() - 30_000);
      await tx.run('INSERT INTO identity_nonce VALUES (?,?,?)', subject, p.nonce, p.expiresAt);
      const updatedAt = now();
      await tx.run(
        'INSERT INTO host_visibility (org, hostId, visibility, setBy, updatedAt) VALUES (?, ?, ?, ?, ?) ON CONFLICT(org, hostId) DO UPDATE SET visibility = excluded.visibility, setBy = excluded.setBy, updatedAt = excluded.updatedAt',
        org,
        hostId,
        visibility,
        subject,
        updatedAt,
      );
      return { hostId, visibility, setBy: subject, updatedAt };
    });
  }

  return {
    readMemberSettings,
    writeMemberSettings,
    memberProfileId,
    readMemberProfile,
    findMemberProfile,
    writeMemberProfile,
    checkMemberProfile,
    readMemberAvatar,
    writeMemberAvatar,
    deleteMemberAvatar,
    visibleHosts,
    memberRosterView,
    setHostVisibility,
  };
}
