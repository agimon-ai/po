import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-persist/sqlite';
import { verifyDeviceSignature, type WebSecurityCryptoService } from '@agimon-ai/po-web-security/deviceProof';
import type { BetterAuthPlugin } from 'better-auth';
import { APIError, createAuthEndpoint } from 'better-auth/api';
import { redeemDeviceCode, type DeviceAuthorizationGrant } from 'better-auth/plugins';
import { Schema } from 'effect';
import { Base64Url } from 'effect/encoding';
import * as z from 'zod';

import { RelayLinkRefusal } from '../../dataTypes/identityHomeErrors';
import { deviceTeam } from './hostedSignIn';

export const PRIVATE_RELAY_LINK_TAG = 'po/private-relay-link/v1';
/** The device-code client a host links as. Its codes never redeem for a session. */
export const RELAY_CLIENT_ID = 'po-relay-host';
const HOST_ID = /^relay-[A-Za-z0-9_-]{43}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
// eslint-disable-next-line no-control-regex
const LABEL = /^[^\u0000-\u001f\u007f]{1,64}$/u;

export interface RelayLinkSession {
  userId: string;
  sessionId: string;
  activeOrg: string | null;
}

/** One mailed code and one registration challenge per approval request. Superseded by migration 14. */
export const PRIVATE_RELAY_PASSKEY_MIGRATION = [
  "CREATE TABLE IF NOT EXISTS identity_relay_passkey (linkId TEXT PRIMARY KEY, subject TEXT NOT NULL, sessionId TEXT NOT NULL, org TEXT NOT NULL, email TEXT NOT NULL, codeHash TEXT, codeExpiresAt INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, sends INTEGER NOT NULL DEFAULT 1, lastSentAt INTEGER NOT NULL, stage TEXT NOT NULL DEFAULT 'mailed' CHECK(stage IN ('mailed','options','used')), challenge TEXT, challengeExpiresAt INTEGER, version INTEGER NOT NULL DEFAULT 1)",
  'CREATE TABLE IF NOT EXISTS identity_relay_credential (credentialID TEXT PRIMARY KEY, subject TEXT NOT NULL, publicKey TEXT NOT NULL, counter INTEGER NOT NULL, transports TEXT, createdAt INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS identity_relay_credential_subject ON identity_relay_credential(subject)',
  'CREATE TABLE IF NOT EXISTS identity_relay_code_send (kind TEXT NOT NULL, key TEXT NOT NULL, sentAt INTEGER NOT NULL)',
  'CREATE INDEX IF NOT EXISTS identity_relay_code_send_key ON identity_relay_code_send(kind, key)',
];

/** Relay-only membership: never an identity device, a federation roster host or a team grant. */
export const PRIVATE_RELAY_LINK_MIGRATION = [
  "CREATE TABLE IF NOT EXISTS identity_relay_link (id TEXT PRIMARY KEY, tokenHash TEXT NOT NULL, hostId TEXT NOT NULL, publicKey TEXT NOT NULL, label TEXT NOT NULL, expiresAt INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','consumed')), subject TEXT, org TEXT, sessionId TEXT, nonce TEXT, challengeExpiresAt INTEGER)",
  "CREATE TABLE IF NOT EXISTS identity_relay_member (org TEXT NOT NULL, hostId TEXT NOT NULL, subject TEXT NOT NULL, publicKey TEXT NOT NULL, label TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1 CHECK(typeof(generation)='integer' AND generation>0 AND generation<=9007199254740991), revoked INTEGER NOT NULL DEFAULT 0, createdAt INTEGER NOT NULL, PRIMARY KEY(org, hostId))",
  'CREATE UNIQUE INDEX IF NOT EXISTS identity_relay_member_host ON identity_relay_member(hostId)',
  // Removing a member, by any path, ends the relay membership. The row stays so a later link bumps the generation.
  'CREATE TRIGGER IF NOT EXISTS identity_relay_member_remove AFTER DELETE ON member BEGIN UPDATE identity_relay_member SET revoked = 1 WHERE org = OLD.organizationId AND subject = OLD.userId; END',
];

/** Approval moved to Better Auth's device authorization: its own requests, passkeys and mailed codes are gone. */
export const PRIVATE_RELAY_DEVICE_CODE_MIGRATION = [
  'DROP TABLE IF EXISTS identity_relay_link',
  'DROP TABLE IF EXISTS identity_relay_passkey',
  'DROP TABLE IF EXISTS identity_relay_credential',
  'DROP TABLE IF EXISTS identity_relay_code_send',
];

/**
 * What discovery may show: never the pairing code or any capability. The public key is the computer's bundle signer,
 * which its relay host id already hashes, so a phone can check the plugins that computer publishes.
 */
export interface LinkedRelayHost {
  hostId: string;
  label: string;
  generation: number;
  publicKey: string;
}

interface RelayCodeFields {
  [field: string]: unknown;
  relayHostId?: string | null;
  relayPublicKey?: string | null;
  relayLabel?: string | null;
}

const invalid = (description: string) =>
  new APIError('BAD_REQUEST', { error: 'invalid_request', error_description: description });
const refused = (description: string) =>
  new APIError('BAD_REQUEST', { error: 'invalid_grant', error_description: description });

/** A host the legacy roster or hub already holds keeps that enrollment; this flow never overrides it. */
async function legacyHolds(tx: SqliteExecutor, hostId: string) {
  return Boolean(
    (await tx.get('SELECT hostId FROM identity_roster_host WHERE hostId = ?', hostId)) ||
    (await tx.get('SELECT hostId FROM identity_hub WHERE hostId = ?', hostId)),
  );
}

const sha256 = async (value: string) =>
  Base64Url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));

/**
 * A host asks Better Auth's `/device/code` as `po-relay-host` with its key. The person allows the code on the same
 * page as a Po Desktop sign-in, in the team they choose there. Only `/private-relay/link/finish` redeems it.
 */
export function privateRelayDeviceGrant(database: () => SqliteDatabase): DeviceAuthorizationGrant {
  return {
    // Better Auth extends its Zod device-code schema with these raw fields.
    requestSchemaFields: {
      hostId: z.string().max(64).optional(),
      publicKey: z.string().max(512).optional(),
      label: z.string().max(256).optional(),
    },
    deviceCodeSchemaFields: {
      relayHostId: { type: 'string', required: false },
      relayPublicKey: { type: 'string', required: false },
      relayLabel: { type: 'string', required: false },
    },
    async authorizeRequest({ request }) {
      if (request.client_id !== RELAY_CLIENT_ID) return undefined;
      const { hostId, publicKey } = request as { hostId?: string; publicKey?: string };
      const label = (request as { label?: string }).label?.trim() ?? '';
      if (!hostId || !HOST_ID.test(hostId) || !publicKey || !BASE64URL.test(publicKey) || !LABEL.test(label))
        throw invalid('Invalid private relay link request');
      if (hostId !== `relay-${await sha256(publicKey)}`) throw invalid('The relay host ID does not match its key');
      if (await legacyHolds(database(), hostId)) throw invalid('Host is already enrolled');
      return {
        clientId: RELAY_CLIENT_ID,
        deviceCodeFields: { relayHostId: hostId, relayPublicKey: publicKey, relayLabel: label },
      };
    },
    assertSessionRedemption({ deviceCode }) {
      if (deviceCode.clientId === RELAY_CLIENT_ID) throw refused('A relay link never signs in');
    },
    getVerificationContext: (deviceCode) =>
      deviceCode.clientId === RELAY_CLIENT_ID ? { relay_label: deviceCode.relayLabel } : undefined,
  };
}

/**
 * The host's poll. Better Auth's `redeemDeviceCode` owns expiry, polling, denial and the one claim; the host proves
 * the key it asked with, and the claim becomes a relay membership instead of a session.
 */
export function privateRelayLinkFinish(
  database: () => SqliteDatabase,
  issuer: string,
  now: () => number,
  membership: (tx: SqliteExecutor, subject: string, org: string) => Promise<string>,
  webSecurityCrypto: WebSecurityCryptoService,
  invalidate?: (org: string, hostId: string, generation: number) => Promise<void>,
): BetterAuthPlugin {
  return {
    id: 'po-private-relay-link',
    endpoints: {
      privateRelayLinkFinish: createAuthEndpoint(
        '/private-relay/link/finish',
        {
          method: 'POST',
          body: Schema.toStandardSchemaV1(
            Schema.Struct({
              device_code: Schema.String.check(Schema.isBetweenLength(1, 191)),
              signature: Schema.String.check(Schema.isBetweenLength(1, 1024)),
            }),
          ),
          metadata: { noStore: true },
        },
        async (ctx) => {
          const { device_code: deviceCode, signature } = ctx.body;
          const { claimedDeviceCode, user } = await redeemDeviceCode<RelayCodeFields, undefined, undefined>({
            ctx,
            deviceCode,
            authorizeRedemption: (code) => {
              if (
                code.clientId !== RELAY_CLIENT_ID ||
                !code.relayPublicKey ||
                !verifyDeviceSignature(
                  code.relayPublicKey,
                  PRIVATE_RELAY_LINK_TAG,
                  [issuer, deviceCode],
                  signature,
                  webSecurityCrypto,
                )
              )
                throw refused('Host proof required');
              return { ownershipWhere: { field: 'clientId', value: RELAY_CLIENT_ID }, context: undefined };
            },
            prepareRedemption: () => undefined,
          });
          const { relayHostId: hostId, relayPublicKey: publicKey, relayLabel: label } = claimedDeviceCode;
          if (!hostId || !publicKey || !label) throw refused('Invalid private relay link');
          const subject = user.id;
          const org = await deviceTeam(ctx.context, deviceCode, subject);
          if (!org) throw refused('Choose a team, then link again');
          // The code is already spent, so a refusal here ends this link instead of leaving it open.
          const previous = await database().transaction(async (tx) => {
            try {
              await membership(tx, subject, org);
            } catch {
              throw new APIError('FORBIDDEN', { error: 'access_denied', error_description: 'Membership required' });
            }
            if (await legacyHolds(tx, hostId)) throw refused('Host is already enrolled');
            const held = await tx.get<{ org: string; subject: string; generation: number }>(
              'SELECT org, subject,generation FROM identity_relay_member WHERE hostId = ?',
              hostId,
            );
            if (held && (held.org !== org || held.subject !== subject)) throw refused('Host is already enrolled');
            if (held)
              await tx.run(
                'UPDATE identity_relay_member SET publicKey=?, label=?, generation=generation+1, revoked=0 WHERE hostId=?',
                publicKey,
                label,
                hostId,
              );
            else
              await tx.run(
                'INSERT INTO identity_relay_member (org, hostId, subject, publicKey, label, createdAt) VALUES (?,?,?,?,?,?)',
                org,
                hostId,
                subject,
                publicKey,
                label,
                now(),
              );
            return held?.generation;
          });
          if (previous) await invalidate?.(org, hostId, previous);
          return ctx.json({ org, hostId, subject });
        },
      ),
    },
  };
}

/** Removing and reading relay memberships. Linking is the device grant above. */
export function createPrivateRelayMembers(
  database: SqliteDatabase,
  membership: (tx: SqliteExecutor, subject: string, org: string) => Promise<string>,
  invalidate?: (org: string, hostId: string, generation: number) => Promise<void>,
) {
  /** A member removes a relay host: their own, or any in a team they own or administer. */
  async function unlink(session: RelayLinkSession, body: unknown) {
    const input = body as { org?: unknown; hostId?: unknown } | null;
    if (typeof input?.org !== 'string' || typeof input.hostId !== 'string')
      throw new RelayLinkRefusal({ status: 400, message: 'Invalid private relay unlink' });
    const { org, hostId } = input as { org: string; hostId: string };
    const generation = await database.transaction(async (tx) => {
      let role: string;
      try {
        role = await membership(tx, session.userId, org);
      } catch (cause) {
        throw new RelayLinkRefusal({ status: 403, message: 'Membership required', cause });
      }
      const held = await tx.get<{ subject: string; generation: number }>(
        'SELECT subject,generation FROM identity_relay_member WHERE org=? AND hostId=? AND revoked=0',
        org,
        hostId,
      );
      if (!held) throw new RelayLinkRefusal({ status: 404, message: 'Unknown host' });
      if (held.subject !== session.userId && role === 'member')
        throw new RelayLinkRefusal({ status: 403, message: 'Not allowed' });
      await tx.run('UPDATE identity_relay_member SET revoked=1 WHERE org=? AND hostId=?', org, hostId);
      return held.generation;
    });
    await invalidate?.(org, hostId, generation);
    return { removed: true as const };
  }

  /** The current relay admission of a host, or undefined once the member left or the host was unlinked. */
  async function hostEnrollment(org: string, hostId: string) {
    if (typeof org !== 'string' || typeof hostId !== 'string') return undefined;
    const row = await database.get<{ publicKey: string; generation: number }>(
      'SELECT r.publicKey, r.generation FROM identity_relay_member r JOIN member m ON m.organizationId = r.org AND m.userId = r.subject WHERE r.org = ? AND r.hostId = ? AND r.revoked = 0',
      org,
      hostId,
    );
    return row ? { publicKey: row.publicKey, generation: row.generation } : undefined;
  }

  /**
   * The signed-in person's own live links in their active team, as minimal rows. Membership is rechecked in the same
   * read; no code, capability or cookie leaves here. No active team or no membership lists nothing.
   */
  async function listLinked(session: Pick<RelayLinkSession, 'activeOrg' | 'userId'>) {
    if (!session.activeOrg) return [] as LinkedRelayHost[];
    return database.all<LinkedRelayHost>(
      'SELECT r.hostId AS hostId, r.label AS label, r.generation AS generation, r.publicKey AS publicKey FROM identity_relay_member r JOIN member m ON m.organizationId = r.org AND m.userId = r.subject WHERE r.org = ? AND r.subject = ? AND r.revoked = 0 ORDER BY r.createdAt, r.hostId',
      session.activeOrg,
      session.userId,
    );
  }

  /** The same current link by host, for a caller who may only see their own. */
  async function findLinked(session: Pick<RelayLinkSession, 'activeOrg' | 'userId'>, hostId: string) {
    if (!session.activeOrg || typeof hostId !== 'string') return undefined;
    return database.get<LinkedRelayHost>(
      'SELECT r.hostId, r.label, r.generation, r.publicKey FROM identity_relay_member r JOIN member m ON m.organizationId = r.org AND m.userId = r.subject WHERE r.org = ? AND r.subject = ? AND r.hostId = ? AND r.revoked = 0 LIMIT 1',
      session.activeOrg,
      session.userId,
      hostId,
    );
  }

  return { unlink, hostEnrollment, listLinked, findLinked };
}
