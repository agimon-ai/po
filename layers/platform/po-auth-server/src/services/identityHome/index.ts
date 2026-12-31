import { applySqliteMigrations } from '@agimon-ai/po-contract/sqlite';
import {
  federationEnrollmentGeneration,
  identityProofFields,
  IDENTITY_DEVICE_KEY_PATH,
  AUTH_BASE_PATH,
  AUTH_BOOTSTRAP_PATH,
  type AuthBootstrap,
  type AuthSession,
  type AuthTeam,
  type DeviceApprovalStatus,
  type DeviceEnrollmentRequest,
  type DeviceEnrollmentResponse,
  type FederationDeletionReceipt,
  type FederationEnvelope,
  type IdentityDeviceKeyRequest,
  type IdentityDeviceKeyResponse,
  type IdentityProof,
  type IdentityTokenClaims,
} from '@agimon-ai/po-core';
import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { PoHostTeamRoster, PoHostTeamSource } from '@agimon-ai/po-core/serverPlugin';
import type { SqliteDatabase, SqliteExecutor } from '@agimon-ai/po-persist/sqlite';
import {
  FEDERATION_FRESHNESS,
  type FederationOrgClaims,
  type FederationTag,
  type FederationValidity,
  type SignedFederationEnvelope,
} from '@agimon-ai/po-web-security';
import {
  federationKeyThumbprint as rawFederationKeyThumbprint,
  resolveWebSecurityCrypto,
  verifyDeviceSignature as rawVerifyDeviceSignature,
  verifyEnvelope as rawVerifyEnvelope,
  type WebSecurityCryptoInput,
} from '@agimon-ai/po-web-security/deviceProof';
import { expo } from '@better-auth/expo';
import { passkey } from '@better-auth/passkey';
import { sso, type SSOOptions } from '@better-auth/sso';
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { symmetricEncrypt, symmetricDecrypt } from 'better-auth/crypto';
import { betterAuth, type BetterAuthOptions } from 'better-auth/minimal';
import { deviceAuthorization, emailOTP, jwt, magicLink, organization } from 'better-auth/plugins';
import { createAccessControl } from 'better-auth/plugins/access';
import { generateExportedKeyPair } from 'better-auth/plugins/jwt';
import { defaultStatements, ownerAc, adminAc, memberAc } from 'better-auth/plugins/organization/access';
import { Result } from 'effect';
import { Base64, Base64Url } from 'effect/encoding';
import { createLocalJWKSet, jwtVerify } from 'jose';

import {
  GlobalTierRefusal,
  IdentityRefusal,
  RelayLinkRefusal,
  RosterRefusal,
} from '../../dataTypes/identityHomeErrors';
import type {
  PersonalOrgTrigger,
  IdentityWorkspaceAllocation,
  IdentityWorkspaceProvisioningResult,
  IdentityWorkspaceCreationIntent,
  IdentityProvisioningItem,
} from '../../schemas/apiContracts';
import { appleTokenService, type AppleTokenConfig } from '../appleTokens';
import { authLanguage } from '../authLocale';
import type { AuthLanguageSource } from '../authLocale/type';
import type { IdentityEmailSender } from '../emailSender';
import { openIdentity, poAdapter } from '../sqliteAdapter';
import { createGlobalTier, MEMBER_AVATAR_MAX_BYTES } from './globalTier';
import {
  accountChallenge,
  accountTwoFactor,
  authMail,
  deviceTeamChoice,
  emailSendLimit,
  type AuthCodeType,
} from './hostedSignIn';
import {
  membershipMigration,
  membershipAuthority,
  ensureOrgLocationHint,
  deliverRevocation,
  orgClaims,
  type RevocationPorts,
} from './membership';
import {
  createPrivateRelayMembers,
  PRIVATE_RELAY_DEVICE_CODE_MIGRATION,
  PRIVATE_RELAY_LINK_MIGRATION,
  PRIVATE_RELAY_PASSKEY_MIGRATION,
  privateRelayDeviceGrant,
  privateRelayLinkFinish,
  type RelayLinkSession,
} from './privateRelayLink';
import { createIssuerRoster, ROSTER_PROOF_HEADER } from './roster';

declare const __PO_NO_SSO__: boolean;
const enterpriseSso = typeof __PO_NO_SSO__ === 'undefined' || !__PO_NO_SSO__;

export interface IdentityHomeConfig {
  issuer: string;
  /** Versioned operator secret used by Better Auth to wrap signing and provider keys. */
  jwtKeyWrap: string;
  filename?: string;
  socialProviders?: BetterAuthOptions['socialProviders'];
  /** Server-only Better Auth SSO settings. Omit to keep the plugin defaults. */
  sso?: SSOOptions;
  apple?: AppleTokenConfig;
  webPasskeys?: { rpID: string; origin: string };
  /**
   * Hosts may link to the private relay. They ask a device code as `po-relay-host`, the person allows it on the
   * `deviceSignIn` page, and the host redeems it for a relay membership, never a session. Needs `deviceSignIn`.
   */
  privateRelay?: boolean;
  /** Email and password accounts, verified by a mailed link before their first sign-in. */
  emailPassword?: boolean;
  /**
   * False when no mail service is set up. Nothing that needs a mailed link or code is offered: no email links, no
   * email codes, and no public password sign-up. The owner's first account comes from `ownerBootstrap` instead.
   */
  emailConfigured?: boolean;
  /** Po Desktop's device sign-in: the page that allows a code, and the one client that may ask for one. */
  deviceSignIn?: { verificationUri: string; clientId: string };
  /** False on a host that signs people in but runs no Po Cloud, such as a Node server. The bootstrap says so. */
  cloud?: boolean;
  /** The page an invitation email opens, followed by the invitation id. Absent mails the id itself. */
  invitationUrl?: string;
  /**
   * Where the host states each caller's address, for sign-in limits. The host must overwrite `header` on every outside
   * request. With `trustedProxies` (addresses or CIDR ranges) the header is a forwarded chain ending at the socket
   * peer, and the first address from the right that is not a trusted proxy is the caller. Absent means Cloudflare's
   * `cf-connecting-ip`, where a request without it is the Worker's own and is not limited.
   */
  clientAddress?: { header: string; trustedProxies?: string[] };
}

type PurgeResult = { status: 'complete'; receipt: string } | { status: 'pending' };
type AccountPurge = { issuer: string; rawIssuer?: string; subject: string };

export interface IdentityHomePorts extends RevocationPorts {
  readonly crypto: WebSecurityCryptoInput;
  /** PBKDF2-SHA256, 32 bytes. Hosts with a Web Crypto iteration limit supply a compatible implementation. */
  readonly recoveryPbkdf2?: (code: string, salt: string, iterations: number) => Promise<Uint8Array>;
  invalidateRelay?: (org: string, hostId: string, generation: number, deviceAdmissionId?: string) => Promise<void>;
  /** Host-owned config policy, beyond the issuer's portable-key and profile validation. Throws on invalid values. */
  validateMemberSettings?: (content: string) => void;
  /** Current host catalogs; omitted hosts keep English fallbacks. */
  language?: AuthLanguageSource;
  reportOverduePurge?: (job: { id: string; due_at: number; attempts: number }) => void;
  sqlite: PoSqliteService;
  email: IdentityEmailSender;
  now?: () => number;
  appleFetch?: typeof fetch;
  /** Routes a notice to each trusted account device. No provider-specific push dependency. */
  notifyTrustedDevice?: (notice: {
    issuer: string;
    subject: string;
    deviceId: string;
    recoveryId: string;
    dueAt: number;
  }) => Promise<void>;
  startupStage?: (stage: 'auth-schema' | 'registry-migrations' | 'issuer-keys' | 'recovery-alarm') => void;
  /** Host arms its durable alarm or Node scheduler. Undefined means no pending recovery. */
  scheduleRecovery?: (dueAt: number | undefined) => Promise<void>;
  /** Current roster authority, not a key supplied by the mint caller. Absent means C2 fails closed. */
  callingHostKey?: (networkId: string, hostId: string) => Promise<string | undefined>;
  /** Idempotent purge of the personal org and all its cloud workspaces. */
  purgePersonalOrg?: (orgId: string) => Promise<PurgeResult>;
  purgeAccount?: (account: AccountPurge) => Promise<PurgeResult>;
  /** Idempotent cross-object materialization. Missing consumer leaves durable pending work. */
  materializeWorkspace?: (allocation: IdentityProvisioningItem['payload']) => Promise<void>;
  revokeAppleToken?: (encryptedToken: string) => Promise<void>;
  /** Runs beside each invitation email, for example to push the invitee's phones. Must not reject. */
  invited?: (invite: {
    email: string;
    invitationId: string;
    inviterName: string;
    organizationName: string;
  }) => Promise<void>;
}

interface RateRule {
  window: number;
  max: number;
}

/**
 * Applies `rule` (or Better Auth's default for the path) per caller address. A host that stamps addresses limits a
 * request without one too, in one shared bucket; on Cloudflare only the Worker's own calls lack the edge header.
 */
function perClientLimit(header: string, stamped: boolean, rule?: RateRule) {
  return (request: Request, current: RateRule): RateRule | false =>
    stamped || request.headers.get(header) ? (rule ?? current) : false;
}

/** Where the first owner account is created on a host without mail. The page that posts here is in identityWebRoutes. */
export const OWNER_BOOTSTRAP_PATH = '/api/auth/owner-bootstrap';
/** How long a printed owner link works. A restart prints a new one while there is still no account. */
export const OWNER_BOOTSTRAP_TTL_MS = 15 * 60 * 1000;

/** Hosted Workers cap Web Crypto at 100,000 rounds. Keep the full work factor and existing verifier format. */
export const portableRecoveryPbkdf2: NonNullable<IdentityHomePorts['recoveryPbkdf2']> = (code, salt, iterations) =>
  pbkdf2Async(sha256, code, salt, { c: iterations, dkLen: 32 });
/** Keep ownership until migrations, issuer keys and the first recovery alarm have all succeeded. */
export async function createIdentityHome(config: IdentityHomeConfig, ports: IdentityHomePorts) {
  let database: SqliteDatabase | undefined;
  try {
    return await initializeIdentityHome(config, ports, async (options) => {
      database = await openIdentity(ports.sqlite, options, config.filename);
      return database;
    });
  } catch (error) {
    await database?.close();
    throw error instanceof Error ? error : new Error('Identity startup failed', { cause: error });
  }
}

async function initializeIdentityHome(
  config: IdentityHomeConfig,
  ports: IdentityHomePorts,
  open: (options: BetterAuthOptions) => Promise<SqliteDatabase>,
) {
  const webSecurityCrypto = resolveWebSecurityCrypto(ports.crypto);
  const federationKeyThumbprint = (spki: string) => rawFederationKeyThumbprint(spki, webSecurityCrypto);
  const verifyDeviceSignature = (spki: string, tag: string, fields: readonly string[], signature: string) =>
    rawVerifyDeviceSignature(spki, tag, fields, signature, webSecurityCrypto);
  const verifyEnvelope = <T extends FederationValidity>(
    spki: string,
    expectedTag: FederationTag,
    envelope: SignedFederationEnvelope<T>,
    timestamp: number,
  ) => rawVerifyEnvelope(spki, expectedTag, envelope, timestamp, webSecurityCrypto);
  if (config.jwtKeyWrap.length < 32) throw new Error('Identity key-wrap secret must contain at least 32 characters');
  const now = ports.now ?? Date.now;
  const apple = config.apple ? appleTokenService(config.apple, ports.appleFetch) : undefined;
  const socialProviders = { ...config.socialProviders };
  const appleProvider = config.socialProviders?.apple;
  if (apple && appleProvider)
    socialProviders.apple = {
      ...(typeof appleProvider === 'function' ? await appleProvider() : appleProvider),
      verifyIdToken: apple.verifyIdToken,
    };
  const ac = createAccessControl(defaultStatements);
  const mail = authMail(ports.email, ports.language);
  const addressHeader = config.clientAddress?.header ?? 'cf-connecting-ip';
  const limit = (rule?: RateRule) => perClientLimit(addressHeader, config.clientAddress !== undefined, rule);
  const options = {
    baseURL: config.issuer,
    secret: config.jwtKeyWrap,
    disabledPaths: ['/token', '/delete-user', '/delete-user/callback', '/totp/generate', '/two-factor/get-totp-uri'],
    trustedOrigins: [config.issuer, 'po://'],
    // Better Auth only enables this in production by default. Database storage keeps buckets in the
    // identity SQLite file, so they are shared across a Durable Object's requests and restarts.
    // Buckets are keyed on the address the host states (`clientAddress`), never on a header a caller can choose.
    rateLimit: {
      enabled: true,
      storage: 'database',
      customRules: {
        '/email-otp/send-verification-otp': limit({ window: 60, max: 3 }),
        '/sign-in/email-otp': limit({ window: 60, max: 3 }),
        // Each request mails someone, so it is held to the same pace as a sign-in code.
        '/request-password-reset': limit({ window: 60, max: 3 }),
        // Replaces the device plugin's 5 checks per 30 minutes per address, which locked a person out for half an hour
        // after a few retries. Up to 300 checks over a code's 30-minute life is still nothing against about 32^8 codes.
        '/device': limit({ window: 60, max: 10 }),
        '/**': limit(),
      },
    },
    // Only the host's stated header is read. Other forwarding headers never key a bucket.
    advanced: {
      ipAddress: {
        ipAddressHeaders: [addressHeader],
        ...(config.clientAddress?.trustedProxies?.length
          ? { trustedProxies: config.clientAddress.trustedProxies }
          : {}),
      },
    },
    // No auth diagnostics may emit addresses, provider tokens or response bodies.
    logger: { disabled: true },
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    // A person with one team signs in to it, however they sign in. The Team pages read the active team from the
    // session, and only a person with several teams is ever asked to choose.
    databaseHooks: {
      session: {
        create: {
          before: async (
            session: { userId: string; activeOrganizationId?: string | null },
            context: {
              context: {
                adapter: {
                  findMany<T>(query: {
                    model: string;
                    where: { field: string; value: string }[];
                    limit: number;
                  }): Promise<T[]>;
                };
              };
            } | null,
          ) => {
            if (session.activeOrganizationId || !context) return;
            const teams = await context.context.adapter.findMany<{ organizationId: string }>({
              model: 'member',
              where: [{ field: 'userId', value: session.userId }],
              limit: 2,
            });
            if (teams.length !== 1) return;
            return { data: { ...session, activeOrganizationId: teams[0]!.organizationId } };
          },
        },
      },
    },
    ...(config.emailPassword
      ? {
          emailAndPassword: {
            enabled: true,
            requireEmailVerification: true,
            // Without mail a new account could never confirm its address, so nobody may sign up publicly.
            disableSignUp: config.emailConfigured === false,
            sendResetPassword: ({ user, url, token }, request) =>
              mail.link('reset-password', user.email, url, token, undefined, undefined, request?.headers),
          },
        }
      : {}),
    emailVerification: {
      autoSignInAfterVerification: true,
      sendOnSignIn: true,
      sendVerificationEmail: ({ user, url, token }, request) =>
        mail.link('verify-email', user.email, url, token, undefined, undefined, request?.headers),
    },
    socialProviders,
    plugins: [
      accountTwoFactor(),
      accountChallenge(config.issuer),
      organization({
        // D7: signed-in self-host shares one issuer, so people create orgs and invite members.
        // Personal orgs are still created only by ensurePersonalOrg through the adapter.
        allowUserToCreateOrganization: true,
        // An invitation binds to an address, so only a verified owner of that address may accept it.
        requireEmailVerificationOnInvitation: true,
        // The mail and every Team page promise 7 days; Better Auth's own default is 48 hours.
        invitationExpiresIn: 7 * 24 * 60 * 60,
        async sendInvitationEmail({ id, email, organization: invitedTo, inviter }, request) {
          const { t } = authLanguage(request?.headers, ports.language);
          const inviterName = inviter.user.name || inviter.user.email;
          await Promise.all([
            config.invitationUrl
              ? mail.link(
                  'invitation',
                  email,
                  `${config.invitationUrl}${id}`,
                  id,
                  inviterName,
                  invitedTo.name,
                  request?.headers,
                )
              : ports.email.send({
                  to: email,
                  subject: t('auth.email.invitation.subject', 'Join {organization} on Po', {
                    organization: invitedTo.name,
                  }),
                  text: t(
                    'auth.email.invitation.noLink',
                    '{invitedBy} invited you to {organization}. Sign in to Po with this address and accept invitation {id}.',
                    { invitedBy: inviterName, organization: invitedTo.name, id },
                  ),
                }),
            ports.invited?.({ email, invitationId: id, inviterName, organizationName: invitedTo.name }),
          ]);
        },
        ac,
        roles: {
          owner: ac.newRole(ownerAc.statements),
          admin: ac.newRole(adminAc.statements),
          member: ac.newRole(memberAc.statements),
        },
      }),
      jwt({
        disableSettingJwtHeader: true,
        jwks: { keyPairConfig: { alg: 'ES256' }, gracePeriod: FEDERATION_FRESHNESS.jwks / 1000 },
        jwt: { issuer: config.issuer },
      }),
      expo(),
      ...(config.emailConfigured === false
        ? []
        : [
            emailOTP({
              // Pinned to Better Auth 1.7.12 defaults so an upgrade cannot loosen them.
              expiresIn: 300,
              allowedAttempts: 3,
              // A copy of the database never yields a usable code.
              storeOTP: 'hashed',
              async sendVerificationOTP({ email, otp, type }, context) {
                await mail.code(email, otp, type as AuthCodeType, context?.headers);
              },
            }),
            magicLink({
              async sendMagicLink({ email, url, token }, context) {
                await mail.link('magic-link', email, url, token, undefined, undefined, context?.headers);
              },
            }),
          ]),
      emailSendLimit(() => database, now, ports.language),
      ...(config.deviceSignIn
        ? [
            deviceAuthorization({
              verificationUri: config.deviceSignIn.verificationUri,
              expiresIn: '30m',
              interval: '5s',
              userCodeLength: 8,
              deviceCodeLength: 40,
              validateClient: (clientId) => clientId === config.deviceSignIn?.clientId,
              ...(config.privateRelay ? { grant: privateRelayDeviceGrant(() => database) } : {}),
            }),
            deviceTeamChoice(ports.language),
            ...(config.privateRelay
              ? [
                  privateRelayLinkFinish(
                    () => database,
                    config.issuer,
                    now,
                    (tx, subject, org) => membership(tx, subject, org),
                    webSecurityCrypto,
                    ports.invalidateRelay,
                  ),
                ]
              : []),
          ]
        : []),
      ...(enterpriseSso ? [sso(config.sso)] : []),
      ...(config.webPasskeys ? [passkey({ rpID: config.webPasskeys.rpID, origin: config.webPasskeys.origin })] : []),
    ],
  } satisfies BetterAuthOptions;
  ports.startupStage?.('auth-schema');
  const database = await open(options);
  ports.startupStage?.('registry-migrations');
  await applySqliteMigrations(
    database,
    [
      {
        version: 1,
        statements: [
          'CREATE TABLE identity_enrolled (subject TEXT PRIMARY KEY)',
          'CREATE TABLE identity_device (id TEXT PRIMARY KEY, subject TEXT NOT NULL, publicKey TEXT NOT NULL, jkt TEXT NOT NULL, revoked INTEGER NOT NULL DEFAULT 0)',
          'CREATE TABLE identity_nonce (subject TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY(subject, nonce))',
          'CREATE TABLE identity_revocation (sequence INTEGER PRIMARY KEY AUTOINCREMENT, subject TEXT NOT NULL, deviceId TEXT, createdAt INTEGER NOT NULL)',
          'CREATE TABLE identity_revoked_grant (id TEXT PRIMARY KEY)',
          'CREATE TABLE identity_apple (subject TEXT PRIMARY KEY, ciphertext TEXT NOT NULL)',
          'CREATE TABLE identity_outbox (id TEXT PRIMARY KEY, kind TEXT NOT NULL, payload TEXT NOT NULL)',
        ],
      },
      {
        version: 2,
        statements: [
          "ALTER TABLE identity_device ADD COLUMN trust TEXT NOT NULL DEFAULT 'tofu'",
          'ALTER TABLE identity_device ADD COLUMN organizationId TEXT',
          'ALTER TABLE identity_device ADD COLUMN enrollmentEpoch INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE identity_device ADD COLUMN assurance TEXT',
          'ALTER TABLE identity_revocation ADD COLUMN epoch INTEGER',
          "CREATE TABLE identity_epoch (subject TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(typeof(epoch) = 'integer' AND epoch > 0 AND epoch <= 9007199254740991))",
          "CREATE TRIGGER identity_epoch_monotonic BEFORE UPDATE ON identity_epoch WHEN NEW.epoch <= OLD.epoch OR NEW.subject != OLD.subject BEGIN SELECT RAISE(ABORT, 'Recovery epoch must increase'); END",
          'CREATE TABLE identity_recovery_code (subject TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL)',
          'CREATE TABLE identity_recovery (id TEXT PRIMARY KEY, subject TEXT NOT NULL UNIQUE, deviceId TEXT NOT NULL UNIQUE, publicKey TEXT NOT NULL, jkt TEXT NOT NULL, assurance TEXT, dueAt INTEGER NOT NULL, cancelHash TEXT NOT NULL)',
          'CREATE TABLE identity_envelope (signature TEXT PRIMARY KEY, expiresAt INTEGER NOT NULL)',
          'CREATE TABLE identity_approval (code TEXT PRIMARY KEY, subject TEXT NOT NULL, deviceId TEXT NOT NULL, publicKey TEXT NOT NULL, org TEXT NOT NULL, expiresAt INTEGER NOT NULL, approval TEXT)',
          'CREATE TABLE identity_hub (hostId TEXT PRIMARY KEY, subject TEXT NOT NULL, publicKey TEXT NOT NULL)',
        ],
      },
      {
        version: 3,
        statements: [
          'CREATE TABLE identity_hub_network (hostId TEXT NOT NULL, networkId TEXT NOT NULL, PRIMARY KEY(hostId, networkId))',
          'ALTER TABLE identity_hub ADD COLUMN revoked INTEGER NOT NULL DEFAULT 0',
          'CREATE TABLE identity_host_nonce (hostId TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY(hostId, nonce))',
        ],
      },
      {
        version: 4,
        statements: [
          "CREATE TRIGGER IF NOT EXISTS identity_epoch_monotonic BEFORE UPDATE ON identity_epoch WHEN typeof(NEW.epoch) != 'integer' OR NEW.epoch <= OLD.epoch OR NEW.epoch > 9007199254740991 OR NEW.subject != OLD.subject BEGIN SELECT RAISE(ABORT, 'Recovery epoch must increase'); END",
          'CREATE TABLE identity_personal_org (issuer TEXT NOT NULL, subject TEXT NOT NULL, organizationId TEXT NOT NULL, workspaceId TEXT, PRIMARY KEY(issuer, subject))',
          'CREATE TABLE identity_workspace (workspaceId TEXT PRIMARY KEY, orgId TEXT NOT NULL)',
          'CREATE INDEX identity_workspace_org ON identity_workspace(orgId)',
          `INSERT INTO identity_personal_org (issuer, subject, organizationId) SELECT '${config.issuer.replaceAll("'", "''")}', marker, organizationId FROM first_workspace`,
        ],
      },
      {
        version: 5,
        statements: [
          'CREATE TABLE identity_roster_key (id INTEGER PRIMARY KEY, ciphertext TEXT NOT NULL)',
          'CREATE TABLE identity_roster_epoch (networkId TEXT PRIMARY KEY, epoch INTEGER NOT NULL CHECK(epoch > 0 AND epoch <= 9007199254740991))',
          'CREATE TABLE identity_roster_host (networkId TEXT NOT NULL, hostId TEXT NOT NULL, subject TEXT NOT NULL, entry TEXT NOT NULL, evicted INTEGER NOT NULL DEFAULT 0, changedEpoch INTEGER, PRIMARY KEY(networkId,hostId))',
          'CREATE TABLE identity_roster_change (networkId TEXT NOT NULL, epoch INTEGER NOT NULL, entry TEXT NOT NULL)',
          'CREATE TABLE identity_roster_nonce (networkId TEXT NOT NULL, hostId TEXT NOT NULL, nonce TEXT NOT NULL, expiresAt INTEGER NOT NULL, PRIMARY KEY(networkId,hostId,nonce))',
          // Membership is owned by Better Auth. Triggers cover every write path, including deletion.
          ...['INSERT', 'UPDATE', 'DELETE'].map(
            (operation) =>
              `CREATE TRIGGER identity_roster_member_${operation.toLowerCase()} AFTER ${operation} ON member BEGIN INSERT INTO identity_roster_epoch VALUES (${operation === 'DELETE' ? 'OLD' : 'NEW'}.organizationId, 1) ON CONFLICT(networkId) DO UPDATE SET epoch = epoch + 1; END`,
          ),
          'CREATE TRIGGER identity_roster_member_remove AFTER DELETE ON member BEGIN UPDATE identity_roster_host SET evicted = 1 WHERE networkId = OLD.organizationId AND subject = OLD.userId; END',
        ],
      },
      {
        version: 6,
        statements: [
          'ALTER TABLE identity_outbox ADD COLUMN created_at INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE identity_outbox ADD COLUMN due_at INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE identity_outbox ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0',
          `UPDATE identity_outbox SET created_at = ${now()}, due_at = ${now() + FEDERATION_FRESHNESS.accountPurge}`,
          'ALTER TABLE identity_hub ADD COLUMN deviceKeyId TEXT',
          'CREATE TABLE identity_deleted_org (networkId TEXT PRIMARY KEY, deletedAt INTEGER NOT NULL)',
          "CREATE TRIGGER identity_grant_member_remove AFTER DELETE ON member BEGIN INSERT INTO identity_epoch VALUES (OLD.userId, 1) ON CONFLICT(subject) DO UPDATE SET epoch = epoch + 1; INSERT INTO identity_revocation (subject, createdAt, epoch) SELECT OLD.userId, CAST(unixepoch('subsec') * 1000 AS INTEGER), epoch FROM identity_epoch WHERE subject=OLD.userId; END",
        ],
      },
      {
        version: 7,
        statements: [
          "ALTER TABLE identity_hub ADD COLUMN enrollmentGeneration INTEGER NOT NULL DEFAULT 1 CHECK(typeof(enrollmentGeneration)='integer' AND enrollmentGeneration>0 AND enrollmentGeneration<=9007199254740991)",
          "ALTER TABLE identity_roster_host ADD COLUMN enrollmentGeneration INTEGER NOT NULL DEFAULT 1 CHECK(typeof(enrollmentGeneration)='integer' AND enrollmentGeneration>0 AND enrollmentGeneration<=9007199254740991)",
          'CREATE TABLE identity_hub_removal (hostId TEXT NOT NULL, enrollmentGeneration INTEGER NOT NULL, publicKey TEXT NOT NULL, subject TEXT NOT NULL, removedAt INTEGER NOT NULL, receipt TEXT NOT NULL, PRIMARY KEY(hostId,enrollmentGeneration))',
        ],
      },
      {
        version: 8,
        statements: [
          'ALTER TABLE identity_device ADD COLUMN name TEXT',
          'ALTER TABLE identity_device ADD COLUMN model TEXT',
          'ALTER TABLE identity_device ADD COLUMN lastActiveAt INTEGER',
          'ALTER TABLE identity_recovery_code ADD COLUMN createdAt INTEGER',
          'ALTER TABLE identity_approval ADD COLUMN name TEXT',
          'ALTER TABLE identity_approval ADD COLUMN model TEXT',
          'ALTER TABLE identity_approval ADD COLUMN requestedAt INTEGER',
          'ALTER TABLE identity_approval ADD COLUMN rejected INTEGER NOT NULL DEFAULT 0',
        ],
      },
      {
        version: 9,
        // New databases get this from the Better Auth schema; older ones predate database rate limits.
        statements: [
          'CREATE TABLE IF NOT EXISTS "rateLimit" ("id" TEXT PRIMARY KEY, "key" TEXT NOT NULL UNIQUE, "count" INTEGER NOT NULL, "lastRequest" INTEGER NOT NULL)',
        ],
      },
      {
        version: 10,
        // Global tier (D8, D9). Hosts registered before this have no visibility row and stay org-visible.
        statements: [
          'CREATE TABLE IF NOT EXISTS member_settings (org TEXT NOT NULL, subject TEXT NOT NULL, yaml TEXT NOT NULL, hash TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(org, subject))',
          "CREATE TABLE IF NOT EXISTS host_visibility (org TEXT NOT NULL, hostId TEXT NOT NULL, visibility TEXT NOT NULL CHECK(visibility IN ('org','member')), setBy TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(org, hostId))",
          // Settings belong to the membership: leaving an org discards them on every removal path.
          'CREATE TRIGGER IF NOT EXISTS member_settings_member_remove AFTER DELETE ON member BEGIN DELETE FROM member_settings WHERE org = OLD.organizationId AND subject = OLD.userId; END',
        ],
      },
      {
        version: 11,
        // Mail sent per address, counted by the email send limit.
        statements: [
          'CREATE TABLE IF NOT EXISTS identity_email_send (email TEXT NOT NULL, sentAt INTEGER NOT NULL)',
          'CREATE INDEX IF NOT EXISTS identity_email_send_email ON identity_email_send(email)',
        ],
      },
      {
        version: 12,
        // Private relay enrollment: pending requests and relay-only memberships, apart from the federation roster.
        statements: PRIVATE_RELAY_LINK_MIGRATION,
      },
      {
        version: 13,
        statements: PRIVATE_RELAY_PASSKEY_MIGRATION,
      },
      {
        version: 14,
        statements: PRIVATE_RELAY_DEVICE_CODE_MIGRATION,
      },
      {
        version: 15,
        // One avatar per membership, like member_settings; leaving the org discards it.
        statements: [
          'CREATE TABLE IF NOT EXISTS member_avatar (org TEXT NOT NULL, subject TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL, updatedAt INTEGER NOT NULL, PRIMARY KEY(org, subject))',
          'CREATE TRIGGER IF NOT EXISTS member_avatar_member_remove AFTER DELETE ON member BEGIN DELETE FROM member_avatar WHERE org = OLD.organizationId AND subject = OLD.userId; END',
        ],
      },
      { version: 16, statements: membershipMigration },
      {
        version: 17,
        statements: [
          'ALTER TABLE identity_outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0',
          'ALTER TABLE identity_outbox ADD COLUMN last_error TEXT',
          'CREATE TABLE identity_workspace_creation_intents(workspace_id TEXT PRIMARY KEY, org_id TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE, name TEXT, coordinator_home INTEGER NOT NULL)',
          'CREATE UNIQUE INDEX identity_workspace_home ON identity_workspace_creation_intents(org_id) WHERE coordinator_home=1',
          'CREATE TRIGGER identity_workspace_remove_intent AFTER DELETE ON identity_workspace BEGIN DELETE FROM identity_workspace_creation_intents WHERE workspace_id=OLD.workspaceId; END',
          'CREATE INDEX IF NOT EXISTS identity_outbox_retry ON identity_outbox(next_attempt_at,id)',
          'CREATE INDEX IF NOT EXISTS identity_outbox_fresh ON identity_outbox(next_attempt_at,created_at) WHERE next_attempt_at=0',
          'CREATE INDEX IF NOT EXISTS identity_outbox_due ON identity_outbox(kind,due_at,id)',
          'CREATE INDEX IF NOT EXISTS identity_outbox_kind_retry ON identity_outbox(kind,next_attempt_at,id)',
          'CREATE INDEX IF NOT EXISTS identity_nonce_expiry ON identity_nonce(expiresAt)',
          'CREATE INDEX IF NOT EXISTS identity_host_nonce_expiry ON identity_host_nonce(expiresAt)',
          'CREATE INDEX IF NOT EXISTS identity_roster_nonce_expiry ON identity_roster_nonce(expiresAt)',
          'CREATE INDEX IF NOT EXISTS identity_envelope_expiry ON identity_envelope(expiresAt)',
          'CREATE INDEX IF NOT EXISTS identity_recovery_due ON identity_recovery(dueAt)',
          'CREATE INDEX IF NOT EXISTS identity_approval_expiry ON identity_approval(expiresAt)',
          'CREATE INDEX IF NOT EXISTS identity_approval_device ON identity_approval(subject,deviceId,publicKey)',
          'CREATE INDEX IF NOT EXISTS identity_revocation_subject ON identity_revocation(subject,sequence)',
          'CREATE INDEX IF NOT EXISTS identity_revocation_created ON identity_revocation(createdAt)',
          'CREATE INDEX IF NOT EXISTS identity_roster_active ON identity_roster_host(networkId,evicted,hostId)',
          'CREATE INDEX IF NOT EXISTS identity_roster_subject ON identity_roster_host(subject,networkId)',
          'CREATE INDEX IF NOT EXISTS identity_roster_host_network ON identity_roster_host(hostId,networkId)',
          "CREATE INDEX IF NOT EXISTS identity_roster_kind ON identity_roster_change(networkId,json_extract(entry,'$.payload.change.kind'),epoch)",
          "CREATE INDEX IF NOT EXISTS identity_roster_vote ON identity_roster_change(networkId,json_extract(entry,'$.payload.hostId'),epoch DESC) WHERE json_extract(entry,'$.payload.change.kind')='voter'",
          'CREATE INDEX IF NOT EXISTS identity_hub_subject ON identity_hub(subject,revoked)',
          'CREATE INDEX IF NOT EXISTS identity_hub_network_org ON identity_hub_network(networkId,hostId)',
          'CREATE INDEX IF NOT EXISTS identity_personal_org_id ON identity_personal_org(organizationId)',
        ],
      },
      {
        version: 18,
        statements: [
          // Only organizations created after this migration can elect an original voter.
          'CREATE TABLE identity_genesis_pending(networkId TEXT PRIMARY KEY NOT NULL)',
          'CREATE TRIGGER identity_genesis_new_org AFTER INSERT ON organization BEGIN INSERT INTO identity_genesis_pending VALUES (NEW.id); END',
          'CREATE TABLE identity_roster_genesis(networkId TEXT PRIMARY KEY NOT NULL, hostId TEXT NOT NULL, publicKey TEXT NOT NULL, enrollmentGeneration INTEGER NOT NULL CHECK(enrollmentGeneration > 0), epoch INTEGER NOT NULL CHECK(epoch > 0)) STRICT',
          'CREATE TRIGGER identity_genesis_consume AFTER INSERT ON identity_roster_genesis BEGIN DELETE FROM identity_genesis_pending WHERE networkId=NEW.networkId; END',
          ...['UPDATE', 'DELETE'].map(
            (operation) =>
              `CREATE TRIGGER identity_genesis_no_${operation.toLowerCase()} BEFORE ${operation} ON identity_roster_genesis BEGIN SELECT RAISE(ABORT, 'Immutable roster genesis'); END`,
          ),
        ],
      },
    ],
    { table: 'identity_registry_migrations' },
  );
  ports.startupStage?.('issuer-keys');
  const auth = betterAuth({ ...options, database: poAdapter(database) });
  const authority = membershipAuthority(database, now);
  const roster = await createIssuerRoster(
    database,
    config.issuer,
    config.jwtKeyWrap,
    now,
    membership,
    webSecurityCrypto,
  );
  const globalTier = createGlobalTier(
    database,
    now,
    membership,
    config.issuer,
    webSecurityCrypto,
    ports.validateMemberSettings,
  );
  const relayMembers = createPrivateRelayMembers(database, membership, ports.invalidateRelay);

  function matchesScope(value: object, scope: FederationOrgClaims | undefined, legacy = false) {
    if (!scope) return false;
    const keys = ['orgIncarnation', 'orgRoleRevision', 'orgRevocationEpoch'] as const;
    if (legacy && keys.every((key) => !(key in value))) return scope.orgRevocationEpoch === 0;
    return keys.every((key) => Reflect.get(value, key) === scope[key]);
  }
  async function membership(tx: SqliteExecutor, subject: string, org: string) {
    const person = await tx.get('SELECT id FROM user WHERE id = ?', subject);
    const member = await tx.get<{ role: IdentityTokenClaims['org_role'] }>(
      'SELECT role FROM member WHERE userId = ? AND organizationId = ?',
      subject,
      org,
    );
    if (!person || !member || !['owner', 'admin', 'member'].includes(member.role))
      throw new IdentityRefusal({ status: 403, message: 'Membership required' });
    return member.role;
  }

  async function admit(tx: SqliteExecutor, subject: string, action: string, proof: IdentityProof, publicKey: string) {
    const time = now();
    if (
      !proof ||
      (proof.assurance !== undefined && !['hardware', 'software'].includes(proof.assurance)) ||
      ![proof.issuedAt, proof.expiresAt].every(Number.isSafeInteger) ||
      proof.expiresAt <= proof.issuedAt ||
      proof.expiresAt - proof.issuedAt > 60_000 ||
      proof.issuedAt > time + 30_000 ||
      time >= proof.expiresAt - 30_000 ||
      typeof proof.nonce !== 'string' ||
      !/^[A-Za-z0-9_-]{16,128}$/.test(proof.nonce) ||
      !verifyDeviceSignature(
        publicKey,
        'po/identity-mint/v1',
        identityProofFields(config.issuer, subject, action, proof),
        proof.signature,
      )
    )
      throw new IdentityRefusal({ status: 401, message: 'Fresh device signature required' });
    await tx.run('DELETE FROM identity_nonce WHERE expiresAt < ?', time - 30_000);
    if (await tx.get('SELECT nonce FROM identity_nonce WHERE subject = ? AND nonce = ?', subject, proof.nonce))
      throw new IdentityRefusal({ status: 401, message: 'Device proof already used' });
    await tx.run('INSERT INTO identity_nonce VALUES (?, ?, ?)', subject, proof.nonce, proof.expiresAt);
    await tx.run(
      'UPDATE identity_device SET lastActiveAt = ? WHERE id = ? AND subject = ? AND publicKey = ? AND revoked = 0',
      time,
      proof.deviceId,
      subject,
      publicKey,
    );
  }

  async function personalOrgInTransaction(tx: SqliteExecutor, subject: string, hint?: string | null): Promise<string> {
    if (!(await tx.get('SELECT id FROM user WHERE id = ?', subject)))
      throw new IdentityRefusal({ status: 401, message: 'Account required' });
    const marker = await tx.get<{ organizationId: string }>(
      'SELECT organizationId FROM identity_personal_org WHERE issuer = ? AND subject = ?',
      config.issuer,
      subject,
    );
    if (marker) {
      await membership(tx, subject, marker.organizationId);
      await ensureOrgLocationHint(tx, marker.organizationId, now(), hint);
      return marker.organizationId;
    }
    const adapter = poAdapter(database, tx)(options);
    // Slug collision retries stay inside the transaction, before any partial org writes.
    for (let attempt = 0; attempt < 16; attempt++) {
      const slug = `personal-${crypto.randomUUID()}`;
      if (await tx.get('SELECT id FROM organization WHERE slug = ?', slug)) continue;
      const org = await adapter.create<{ id: string }>({
        model: 'organization',
        data: { name: 'Personal', slug, createdAt: new Date(now()) },
      });
      await adapter.create({
        model: 'member',
        data: { organizationId: org.id, userId: subject, role: 'owner', createdAt: new Date(now()) },
      });
      await ensureOrgLocationHint(tx, org.id, now(), hint);
      await tx.run('INSERT INTO first_workspace VALUES (?, ?)', subject, org.id);
      await tx.run(
        'INSERT INTO identity_personal_org (issuer, subject, organizationId) VALUES (?, ?, ?)',
        config.issuer,
        subject,
        org.id,
      );
      return org.id;
    }
    throw new IdentityRefusal({ status: 409, message: 'Personal organization slug allocation exhausted' });
  }

  async function personalOrg(subject: string, hint?: string | null): Promise<string> {
    return database.transaction((tx) => personalOrgInTransaction(tx, subject, hint));
  }

  async function allocateInTransaction(
    tx: SqliteExecutor,
    orgId: string,
    intent: IdentityWorkspaceCreationIntent = {},
    starter?: { issuer: string; subject: string; org: string; incarnation: number },
  ): Promise<IdentityWorkspaceProvisioningResult> {
    if (intent.coordinatorHome) {
      const existing = await tx.get<{ workspaceId: string; provisioningJobId: string | null }>(
        'SELECT i.workspace_id AS workspaceId, o.id AS provisioningJobId FROM identity_workspace_creation_intents i LEFT JOIN identity_outbox o ON o.id=i.job_id WHERE i.org_id=? AND i.coordinator_home=1',
        orgId,
      );
      if (existing)
        return {
          orgId,
          workspaceId: existing.workspaceId,
          created: false,
          ...(existing.provisioningJobId ? { provisioningJobId: existing.provisioningJobId } : {}),
        };
    }
    // Count durable allocations, including deferred jobs and pre-intent workspaces.
    const usage = await tx.get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM identity_workspace WHERE orgId=?',
      orgId,
    );
    if (usage && usage.count >= 100) throw new IdentityRefusal({ status: 429, message: 'Workspace limit reached' });
    const workspaceId = crypto.randomUUID();
    const provisioningJobId = crypto.randomUUID();
    await tx.run('INSERT INTO identity_workspace (workspaceId,orgId) VALUES (?, ?)', workspaceId, orgId);
    await tx.run(
      'INSERT INTO identity_workspace_creation_intents (workspace_id,org_id,job_id,name,coordinator_home) VALUES (?,?,?,?,?)',
      workspaceId,
      orgId,
      provisioningJobId,
      intent.name ?? null,
      intent.coordinatorHome ? 1 : 0,
    );
    await tx.run(
      'INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ?, ?)',
      provisioningJobId,
      'materialize-workspace',
      JSON.stringify({ orgId, workspaceId, name: intent.name, coordinatorHome: intent.coordinatorHome, starter }),
      now(),
      now() + FEDERATION_FRESHNESS.accountPurge,
    );
    return { orgId, workspaceId, provisioningJobId, created: true };
  }

  async function ensurePersonalOrg(
    subject: string,
    trigger: PersonalOrgTrigger,
    hint?: string | null,
  ): Promise<IdentityWorkspaceAllocation> {
    if (trigger !== 'cloud-workspace')
      throw new IdentityRefusal({ status: 400, message: 'Unsupported personal organization trigger' });
    return database.transaction(async (tx) => {
      const orgId = await personalOrgInTransaction(tx, subject, hint);
      const marker = await tx.get<{ workspaceId: string | null }>(
        'SELECT workspaceId FROM identity_personal_org WHERE issuer = ? AND subject = ?',
        config.issuer,
        subject,
      );
      if (marker?.workspaceId) return { orgId, workspaceId: marker.workspaceId };
      const allocation = await allocateInTransaction(tx, orgId);
      await tx.run(
        'UPDATE identity_personal_org SET workspaceId = ? WHERE issuer = ? AND subject = ?',
        allocation.workspaceId,
        config.issuer,
        subject,
      );
      return { orgId, workspaceId: allocation.workspaceId };
    });
  }

  async function allocateWorkspace(
    subject: string,
    orgId: string,
    intent?: IdentityWorkspaceCreationIntent,
  ): Promise<IdentityWorkspaceProvisioningResult> {
    return database.transaction(async (tx) => {
      await membership(tx, subject, orgId);
      if (!intent?.coordinatorHome) return allocateInTransaction(tx, orgId, intent);
      const [scope] = await orgClaims(tx, subject, orgId);
      if (!scope) throw new IdentityRefusal({ status: 403, message: 'Membership required' });
      return allocateInTransaction(tx, orgId, intent, {
        issuer: config.issuer,
        subject,
        org: orgId,
        incarnation: scope.orgIncarnation,
      });
    });
  }

  async function materializeWorkspaceAllocation({
    orgId,
    workspaceId,
    jobId,
  }: IdentityWorkspaceAllocation & { jobId?: string }) {
    const job = await database.get<{
      kind: string | null;
      payload: string | null;
      id: string | null;
      name: string | null;
      coordinator_home: number | null;
      job_id: string | null;
    }>(
      `SELECT o.kind,o.payload,o.id,i.name,i.coordinator_home,i.job_id FROM identity_workspace w
       LEFT JOIN identity_workspace_creation_intents i ON i.workspace_id=w.workspaceId AND i.org_id=w.orgId
       LEFT JOIN identity_outbox o ON o.id=coalesce(?,i.job_id) WHERE w.orgId=? AND w.workspaceId=?`,
      jobId ?? null,
      orgId,
      workspaceId,
    );
    if (!job || (jobId !== undefined && job.job_id !== null && job.job_id !== jobId))
      throw new IdentityRefusal({ status: 409, message: 'Workspace allocation mismatch' });
    if (job.id === null) return;
    if (job.kind !== 'materialize-workspace' || !job.payload)
      throw new IdentityRefusal({ status: 409, message: 'Workspace job mismatch' });
    let payload: IdentityProvisioningItem['payload'];
    try {
      payload = JSON.parse(job.payload);
    } catch {
      throw new IdentityRefusal({ status: 409, message: 'Workspace payload mismatch' });
    }
    if (
      payload?.orgId !== orgId ||
      payload.workspaceId !== workspaceId ||
      (payload.name ?? null) !== job.name ||
      (payload.coordinatorHome ?? false) !== Boolean(job.coordinator_home)
    )
      throw new IdentityRefusal({ status: 409, message: 'Workspace payload mismatch' });
    if (!ports.materializeWorkspace) throw new Error('Workspace materializer unavailable');
    await deliverJob(job.id, job.payload, () => ports.materializeWorkspace!(payload));
  }

  async function listOrgWorkspaces(subject: string, orgId: string): Promise<IdentityWorkspaceAllocation[]> {
    return database.transaction(async (tx) => {
      await membership(tx, subject, orgId);
      return tx.all<IdentityWorkspaceAllocation>(
        'SELECT orgId, workspaceId FROM identity_workspace WHERE orgId = ? ORDER BY workspaceId',
        orgId,
      );
    });
  }

  async function isWorkspaceAllocatedToOrg(subject: string, orgId: string, workspaceId: string): Promise<boolean> {
    return database.transaction(async (tx) => {
      await membership(tx, subject, orgId);
      return !!(await tx.get(
        'SELECT workspaceId FROM identity_workspace WHERE orgId = ? AND workspaceId = ?',
        orgId,
        workspaceId,
      ));
    });
  }

  async function listProvisioningOutbox(): Promise<IdentityProvisioningItem[]> {
    for (const job of await overduePurges(now())) ports.reportOverduePurge?.(job);
    const jobs = await database.all<{ id: string; payload: string }>(
      "SELECT id, payload FROM identity_outbox WHERE kind = 'materialize-workspace' ORDER BY rowid",
    );
    return jobs.map((job) => ({
      id: job.id,
      kind: 'materialize-workspace',
      payload: JSON.parse(job.payload) as IdentityWorkspaceAllocation,
    }));
  }

  async function ackProvisioningOutbox(id: string): Promise<void> {
    await database.run("DELETE FROM identity_outbox WHERE id = ? AND kind = 'materialize-workspace'", id);
  }

  async function orgRole(subject: string, org: string) {
    return database.transaction((tx) => membership(tx, subject, org));
  }

  /** The same membership rule as orgRole, answered as true or false; storage failures still throw. */
  async function isOrgMember(subject: string, org: string): Promise<boolean> {
    return orgRole(subject, org).then(
      () => true,
      (error: unknown) => {
        if (error instanceof IdentityRefusal) return false;
        throw error;
      },
    );
  }

  /**
   * The one team a person owns, with everyone on it, for the host that admits them. Their Personal organization is
   * not a team. Owning several answers `several`: a host serves one team and never picks.
   */
  async function ownedTeam(subject: string): Promise<PoHostTeamRoster | 'several' | undefined> {
    return database.transaction(async (tx) => {
      const owned = await tx.all<{ org: string }>(
        "SELECT organizationId AS org FROM member WHERE userId = ? AND role = 'owner' AND organizationId NOT IN (SELECT organizationId FROM identity_personal_org)",
        subject,
      );
      if (owned.length === 0) return undefined;
      if (owned.length > 1) return 'several';
      const org = owned[0]!.org;
      return teamRoster(tx, org);
    });
  }

  async function teamRoster(tx: SqliteExecutor, org: string) {
    return {
      org,
      members: await tx.all<{ subject: string; role: string; orgIncarnation: number }>(
        `SELECT m.userId AS subject, m.role, s.incarnation AS orgIncarnation FROM member m
         JOIN identity_org_membership_state s ON s.organizationId=m.organizationId AND s.subject=m.userId AND s.active=1
         WHERE m.organizationId = ? ORDER BY m.createdAt`,
        org,
      ),
    };
  }

  /** Bind from trusted host placement, never request parameters. Recheck ownership on every read. */
  function hostTeamSource(owner: string, org: string): PoHostTeamSource {
    const owns = (tx: SqliteExecutor) =>
      tx.get(
        "SELECT 1 FROM member WHERE organizationId=? AND userId=? AND role='owner' AND organizationId NOT IN (SELECT organizationId FROM identity_personal_org)",
        org,
        owner,
      );
    return {
      issuer: config.issuer,
      async team(subject) {
        if (subject !== owner) return undefined;
        return database.transaction(async (tx) => ((await owns(tx)) ? teamRoster(tx, org) : undefined));
      },
      async settings(subject, requestedOrg) {
        if (requestedOrg !== org) return undefined;
        return database.transaction(async (tx) => {
          if (!(await owns(tx))) return undefined;
          return tx.get<{ yaml: string }>(
            `SELECT COALESCE(s.yaml,'') AS yaml FROM member m JOIN user u ON u.id=m.userId
            LEFT JOIN member_settings s ON s.org=m.organizationId AND s.subject=m.userId
            WHERE m.organizationId=? AND m.userId=? AND m.role IN ('owner','admin','member')`,
            org,
            subject,
          );
        });
      },
    };
  }

  async function federationAuthority(input: { issuer: string; subject: string; org: string; deviceKeyId: string }) {
    return database.transaction(async (tx) => {
      const revocationEpoch = await epoch(tx, input.subject);
      const unknown = { trust: 'unknown' as const, deviceRevoked: true, revocationEpoch };
      if (input.issuer !== config.issuer) return unknown;
      const person = await tx.get('SELECT id FROM user WHERE id = ?', input.subject);
      const member = await tx.get<{ role: string }>(
        'SELECT role FROM member WHERE userId = ? AND organizationId = ?',
        input.subject,
        input.org,
      );
      const device = await tx.get<{ publicKey: string; revoked: number; organizationId: string | null }>(
        'SELECT publicKey, revoked, organizationId FROM identity_device WHERE id = ? AND subject = ?',
        input.deviceKeyId,
        input.subject,
      );
      if (
        !person ||
        !member ||
        !['owner', 'admin', 'member'].includes(member.role) ||
        !device ||
        device.revoked ||
        (device.organizationId && device.organizationId !== input.org)
      )
        return unknown;
      const [claims] = await orgClaims(tx, input.subject, input.org);
      if (!claims) return unknown;
      return {
        orgIncarnation: claims.orgIncarnation,
        orgRoleRevision: claims.orgRoleRevision,
        orgRevocationEpoch: claims.orgRevocationEpoch,
        trust: 'approved' as const,
        deviceRevoked: false,
        revocationEpoch,
        devicePublicKey: device.publicKey,
      };
    });
  }

  async function epoch(tx: SqliteExecutor, subject: string) {
    return (await tx.get<{ epoch: number }>('SELECT epoch FROM identity_epoch WHERE subject = ?', subject))?.epoch ?? 0;
  }

  async function useEnvelope(tx: SqliteExecutor, envelope: { signature: string; payload: { expiresAt: number } }) {
    if (await tx.get('SELECT signature FROM identity_envelope WHERE signature = ?', envelope.signature))
      throw new IdentityRefusal({ status: 401, message: 'Enrollment proof already used' });
    await tx.run('INSERT INTO identity_envelope VALUES (?, ?)', envelope.signature, envelope.payload.expiresAt);
  }

  async function trustedDevice(tx: SqliteExecutor, subject: string, id: string) {
    const device = await tx.get<{ publicKey: string; organizationId: string | null }>(
      'SELECT publicKey, organizationId FROM identity_device WHERE id = ? AND subject = ? AND revoked = 0',
      id,
      subject,
    );
    if (!device) throw new IdentityRefusal({ status: 401, message: 'Current trusted device required' });
    return device;
  }

  function deviceLabel(value: unknown): string | null {
    if (value === undefined) return null;
    if (typeof value !== 'string' || value.length > 64)
      throw new IdentityRefusal({ status: 400, message: 'Device labels must contain 1 to 64 characters' });
    const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
    if (!cleaned) throw new IdentityRefusal({ status: 400, message: 'Device labels must contain 1 to 64 characters' });
    return cleaned;
  }

  async function insertDevice(
    tx: SqliteExecutor,
    subject: string,
    deviceId: string,
    publicKey: string,
    jkt: string,
    trust: DeviceEnrollmentResponse['trust'],
    organizationId: string | null = null,
    assurance?: IdentityProof['assurance'],
    name: string | null = null,
    model: string | null = null,
    lastActiveAt: number | null = null,
  ) {
    if (typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(deviceId))
      throw new IdentityRefusal({ status: 400, message: 'Invalid device ID' });
    if (await tx.get('SELECT id FROM identity_device WHERE id = ?', deviceId))
      throw new IdentityRefusal({ status: 409, message: 'Device already exists' });
    await tx.run(
      'INSERT INTO identity_device (id, subject, publicKey, jkt, trust, organizationId, enrollmentEpoch, assurance, name, model, lastActiveAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      deviceId,
      subject,
      publicKey,
      jkt,
      trust,
      organizationId,
      await epoch(tx, subject),
      assurance ?? null,
      name,
      model,
      lastActiveAt,
    );
  }

  async function codeHash(code: string, salt: string) {
    const iterations = 600_000;
    if (ports.recoveryPbkdf2) return Base64Url.encode(await ports.recoveryPbkdf2(code, salt, iterations));
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(code), 'PBKDF2', false, ['deriveBits']);
    return Base64Url.encode(
      new Uint8Array(
        await crypto.subtle.deriveBits(
          { name: 'PBKDF2', hash: 'SHA-256', iterations, salt: new TextEncoder().encode(salt) },
          key,
          256,
        ),
      ),
    );
  }
  const secret = () => Base64Url.encode(crypto.getRandomValues(new Uint8Array(32)));
  async function digest(value: string) {
    return Base64Url.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))));
  }

  async function enroll(subject: string, proof: DeviceEnrollmentRequest): Promise<DeviceEnrollmentResponse> {
    const publicKey = proof.publicKey ?? '';
    if (
      !verifyDeviceSignature(
        publicKey,
        'po/identity-mint/v1',
        identityProofFields(config.issuer, subject, 'enroll', proof),
        proof.signature,
      )
    )
      throw new IdentityRefusal({ status: 401, message: 'Device proof required' });
    const name = deviceLabel(proof.name);
    const model = deviceLabel(proof.model);
    const jkt = federationKeyThumbprint(publicKey);
    const recoveryCode = secret();
    const salt = secret();
    const hash = await codeHash(recoveryCode, salt);
    return database.transaction(async (tx) => {
      await admit(tx, subject, 'enroll', proof, publicKey);
      if (!(await tx.get('SELECT id FROM user WHERE id = ?', subject)))
        throw new IdentityRefusal({ status: 401, message: 'Account required' });
      let trust: DeviceEnrollmentResponse['trust'] = 'tofu';
      let enrolledName = name;
      let enrolledModel = model;
      if (await tx.get('SELECT subject FROM identity_enrolled WHERE subject = ?', subject)) {
        if (proof.approval) {
          const a = proof.approval.payload;
          const approver = await trustedDevice(tx, subject, a.approverDeviceKeyId);
          if (
            approver.organizationId ||
            a.issuer !== config.issuer ||
            a.subject !== subject ||
            a.newDeviceKey !== publicKey ||
            a.newDeviceKeyId !== proof.deviceId ||
            a.networkId !== proof.org ||
            !verifyEnvelope(approver.publicKey, 'po/device-approval/v1', proof.approval, now())
          )
            throw new IdentityRefusal({ status: 403, message: 'Trusted device approval required' });
          if (
            await tx.get(
              'SELECT code FROM identity_approval WHERE subject = ? AND deviceId = ? AND publicKey = ? AND rejected = 1',
              subject,
              proof.deviceId,
              publicKey,
            )
          )
            throw new IdentityRefusal({ status: 403, message: 'Approval request rejected' });
          await useEnvelope(tx, proof.approval);
          await tx.run(
            'UPDATE identity_device SET lastActiveAt = ? WHERE id = ? AND subject = ?',
            now(),
            a.approverDeviceKeyId,
            subject,
          );
          const requested = await tx.get<{ name: string | null; model: string | null }>(
            'SELECT name, model FROM identity_approval WHERE subject = ? AND deviceId = ? AND publicKey = ?',
            subject,
            proof.deviceId,
            publicKey,
          );
          if (requested) {
            if ((name !== null && name !== requested.name) || (model !== null && model !== requested.model))
              throw new IdentityRefusal({ status: 403, message: 'Device metadata changed' });
            enrolledName = requested.name;
            enrolledModel = requested.model;
          }
          trust = 'approved';
        } else if (proof.hubEnrollment) {
          const h = proof.hubEnrollment.payload;
          const hub = await tx.get<{ publicKey: string }>(
            'SELECT publicKey FROM identity_hub WHERE hostId = ? AND subject = ? AND revoked = 0',
            h.hostId,
            subject,
          );
          if (
            !hub ||
            h.issuer !== config.issuer ||
            h.subject !== subject ||
            h.deviceKeyId !== proof.deviceId ||
            h.devicePublicKey !== publicKey ||
            h.hostPublicKey !== hub.publicKey ||
            typeof h.pairingId !== 'string' ||
            !h.pairingId ||
            !Number.isSafeInteger(h.pairedAt) ||
            h.pairedAt > now() + 30_000 ||
            h.pairedAt < h.issuedAt ||
            h.pairedAt > h.expiresAt ||
            !verifyEnvelope(hub.publicKey, 'po/hub-enrollment/v1', proof.hubEnrollment, now())
          )
            throw new IdentityRefusal({ status: 403, message: 'Owned hub QR enrollment required' });
          await useEnvelope(tx, proof.hubEnrollment);
          trust = 'hub';
        } else throw new IdentityRefusal({ status: 403, message: 'Trusted device approval required' });
      } else {
        await tx.run('INSERT INTO identity_enrolled VALUES (?)', subject);
        await tx.run(
          'INSERT INTO identity_recovery_code (subject, salt, hash, createdAt) VALUES (?, ?, ?, ?)',
          subject,
          salt,
          hash,
          now(),
        );
      }
      if (await tx.get('SELECT id FROM identity_recovery WHERE deviceId = ?', proof.deviceId))
        throw new IdentityRefusal({ status: 409, message: 'Recovery already waiting for device' });
      // ponytail: assurance is self-reported. Upgrade to App Attest or Play Integrity verification.
      await insertDevice(
        tx,
        subject,
        proof.deviceId,
        publicKey,
        jkt,
        trust,
        null,
        proof.assurance,
        enrolledName,
        enrolledModel,
        now(),
      );
      return { deviceId: proof.deviceId, trust, ...(trust === 'tofu' ? { recoveryCode } : {}) };
    });
  }

  async function requestApproval(subject: string, proof: IdentityProof) {
    const publicKey = proof.publicKey ?? '';
    const name = deviceLabel(proof.name);
    const model = deviceLabel(proof.model);
    const code = secret().slice(0, 16);
    const expiresAt = now() + 5 * 60_000;
    await database.transaction(async (tx) => {
      await admit(tx, subject, 'approval-request', proof, publicKey);
      if (!(await tx.get('SELECT subject FROM identity_enrolled WHERE subject = ?', subject)))
        throw new IdentityRefusal({ status: 403, message: 'First-device enrollment required' });
      await tx.run('DELETE FROM identity_approval WHERE expiresAt < ?', now());
      await tx.run('DELETE FROM identity_approval WHERE subject = ? AND deviceId = ?', subject, proof.deviceId);
      await tx.run(
        'INSERT INTO identity_approval (code, subject, deviceId, publicKey, org, expiresAt, approval, name, model, requestedAt) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)',
        code,
        subject,
        proof.deviceId,
        publicKey,
        proof.org,
        expiresAt,
        name,
        model,
        now(),
      );
    });
    return { code, expiresAt };
  }

  async function approvalStatus(subject: string, code: string): Promise<DeviceApprovalStatus> {
    const row = await database.get<{
      deviceId: string;
      publicKey: string;
      org: string;
      expiresAt: number;
      approval: string | null;
      name: string | null;
      model: string | null;
      requestedAt: number | null;
      rejected: number;
    }>(
      'SELECT deviceId, publicKey, org, expiresAt, approval, name, model, requestedAt, rejected FROM identity_approval WHERE code = ? AND subject = ? AND expiresAt > ?',
      code,
      subject,
      now(),
    );
    if (!row) throw new IdentityRefusal({ status: 404, message: 'Approval request unavailable' });
    return {
      name: row.name,
      model: row.model,
      requestedAt: row.requestedAt,
      status: row.rejected ? 'rejected' : row.approval ? 'approved' : 'pending',
      deviceId: row.deviceId,
      publicKey: row.publicKey,
      org: row.org,
      expiresAt: row.expiresAt,
      ...(row.approval ? { approval: JSON.parse(row.approval) as FederationEnvelope<'po/device-approval/v1'> } : {}),
    };
  }

  async function submitApproval(subject: string, code: string, approval: FederationEnvelope<'po/device-approval/v1'>) {
    await database.transaction(async (tx) => {
      const row = await tx.get<{ deviceId: string; publicKey: string; org: string }>(
        'SELECT deviceId, publicKey, org FROM identity_approval WHERE code = ? AND subject = ? AND expiresAt > ? AND approval IS NULL AND rejected = 0',
        code,
        subject,
        now(),
      );
      const a = approval.payload;
      const approver = await trustedDevice(tx, subject, a.approverDeviceKeyId);
      if (
        !row ||
        approver.organizationId ||
        a.issuer !== config.issuer ||
        a.subject !== subject ||
        a.newDeviceKey !== row.publicKey ||
        a.newDeviceKeyId !== row.deviceId ||
        a.networkId !== row.org ||
        !verifyEnvelope(approver.publicKey, 'po/device-approval/v1', approval, now())
      )
        throw new IdentityRefusal({ status: 403, message: 'Matching trusted approval required' });
      await tx.run(
        'UPDATE identity_device SET lastActiveAt = ? WHERE id = ? AND subject = ?',
        now(),
        a.approverDeviceKeyId,
        subject,
      );
      // Actual replay admission occurs atomically with enrollment, not on polling.
      await tx.run('UPDATE identity_approval SET approval = ? WHERE code = ?', JSON.stringify(approval), code);
    });
    return { approved: true };
  }

  async function rejectApproval(subject: string, code: string, proof: IdentityProof) {
    return database.transaction(async (tx) => {
      const signer = await trustedDevice(tx, subject, proof.deviceId);
      if (signer.organizationId) throw new IdentityRefusal({ status: 403, message: 'Unrestricted device required' });
      await admit(tx, subject, 'approval-reject', proof, signer.publicKey);
      const row = await tx.get<{ deviceId: string; org: string }>(
        'SELECT deviceId, org FROM identity_approval WHERE code = ? AND subject = ? AND expiresAt > ? AND approval IS NULL AND rejected = 0',
        code,
        subject,
        now(),
      );
      if (!row || row.deviceId !== proof.targetDeviceId || row.org !== proof.org)
        throw new IdentityRefusal({ status: 403, message: 'Matching pending request required' });
      await tx.run('UPDATE identity_approval SET rejected = 1 WHERE code = ?', code);
      return { rejected: true };
    });
  }

  async function rotateRecoveryCode(subject: string, proof: IdentityProof) {
    const recoveryCode = secret();
    const salt = secret();
    const hash = await codeHash(recoveryCode, salt);
    return database.transaction(async (tx) => {
      const signer = await trustedDevice(tx, subject, proof.deviceId);
      if (signer.organizationId) throw new IdentityRefusal({ status: 403, message: 'Unrestricted device required' });
      await admit(tx, subject, 'rotate-recovery-code', proof, signer.publicKey);
      const createdAt = now();
      await tx.run(
        'INSERT INTO identity_recovery_code (subject, salt, hash, createdAt) VALUES (?, ?, ?, ?) ON CONFLICT(subject) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, createdAt = excluded.createdAt',
        subject,
        salt,
        hash,
        createdAt,
      );
      return { recoveryCode, createdAt };
    });
  }

  async function claimHub(subject: string, claim: FederationEnvelope<'po/hub-claim/v1'>) {
    await database.transaction(async (tx) => {
      const c = claim.payload;
      const signer = await trustedDevice(tx, subject, c.deviceKeyId);
      const e = c.enrollment?.payload;
      if (
        signer.organizationId ||
        c.issuer !== config.issuer ||
        c.subject !== subject ||
        !c.hostId ||
        (c.networkId !== undefined && (typeof c.networkId !== 'string' || !c.networkId)) ||
        !e ||
        e.issuer !== c.issuer ||
        e.subject !== subject ||
        e.hostId !== c.hostId ||
        e.hostPublicKey !== c.hostPublicKey ||
        !federationEnrollmentGeneration(c.enrollmentGeneration) ||
        federationEnrollmentGeneration(c.enrollmentGeneration) !==
          federationEnrollmentGeneration(e.enrollmentGeneration) ||
        e.deviceKeyId !== c.deviceKeyId ||
        e.devicePublicKey !== signer.publicKey ||
        !e.pairingId ||
        !Number.isSafeInteger(e.pairedAt) ||
        e.pairedAt < e.issuedAt ||
        e.pairedAt > now() + 30_000 ||
        e.pairedAt > e.expiresAt ||
        !verifyEnvelope(signer.publicKey, 'po/hub-claim/v1', claim, now()) ||
        !verifyEnvelope(c.hostPublicKey, 'po/hub-enrollment/v1', c.enrollment, now())
      )
        throw new IdentityRefusal({ status: 403, message: 'Valid hub claim required' });
      if (c.networkId) await membership(tx, subject, c.networkId);
      const held = await tx.get<{
        subject: string;
        publicKey: string;
        revoked: number;
        deviceKeyId: string | null;
        enrollmentGeneration: number;
      }>(
        'SELECT subject, publicKey, revoked, deviceKeyId, enrollmentGeneration FROM identity_hub WHERE hostId = ?',
        c.hostId,
      );
      const generation = federationEnrollmentGeneration(c.enrollmentGeneration);
      const removal = held?.revoked
        ? await tx.get<{ removedAt: number }>(
            'SELECT removedAt FROM identity_hub_removal WHERE hostId=? AND enrollmentGeneration=?',
            c.hostId,
            held.enrollmentGeneration,
          )
        : undefined;
      if (
        held
          ? held.subject !== subject ||
            (held.revoked
              ? !removal || generation !== held.enrollmentGeneration + 1 || e.pairedAt <= removal.removedAt
              : generation !== held.enrollmentGeneration ||
                (held.publicKey !== c.hostPublicKey && held.deviceKeyId !== c.deviceKeyId))
          : generation !== 1
      )
        throw new IdentityRefusal({ status: 409, message: 'Hub already claimed' });
      await useEnvelope(tx, claim);
      await tx.run(
        'INSERT INTO identity_hub (hostId, subject, publicKey, deviceKeyId,enrollmentGeneration) VALUES (?, ?, ?, ?,?) ON CONFLICT(hostId) DO UPDATE SET publicKey=excluded.publicKey,deviceKeyId=excluded.deviceKeyId,enrollmentGeneration=excluded.enrollmentGeneration,revoked=0',
        c.hostId,
        subject,
        c.hostPublicKey,
        c.deviceKeyId,
        generation,
      );
      if (c.networkId)
        await tx.run(
          'INSERT INTO identity_hub_network VALUES (?, ?) ON CONFLICT(hostId, networkId) DO NOTHING',
          c.hostId,
          c.networkId,
        );
    });
    return { claimed: true };
  }

  async function deviceKeyLookup(body: IdentityDeviceKeyRequest): Promise<IdentityDeviceKeyResponse | undefined> {
    return database.transaction(async (tx) => {
      const proof = body?.proof;
      const p = proof?.payload;
      if (
        !p ||
        p.issuer !== config.issuer ||
        typeof p.hostId !== 'string' ||
        !p.hostId ||
        typeof p.keyId !== 'string' ||
        !p.keyId ||
        typeof p.nonce !== 'string' ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(p.nonce)
      )
        return undefined;
      const hub = await tx.get<{ subject: string; publicKey: string }>(
        'SELECT subject, publicKey FROM identity_hub WHERE hostId = ? AND revoked = 0',
        p.hostId,
      );
      if (!hub || !verifyEnvelope(hub.publicKey, 'po/host-request/v1', proof, now())) return undefined;
      await tx.run('DELETE FROM identity_host_nonce WHERE expiresAt < ?', now() - 30_000);
      if (await tx.get('SELECT nonce FROM identity_host_nonce WHERE hostId = ? AND nonce = ?', p.hostId, p.nonce))
        return undefined;
      // Consume even a valid proof for a missing or out-of-scope key.
      await tx.run('INSERT INTO identity_host_nonce VALUES (?, ?, ?)', p.hostId, p.nonce, p.expiresAt);
      const device = await tx.get<{
        subject: string;
        publicKey: string;
        revoked: number;
        trust: IdentityDeviceKeyResponse['trust'];
        organizationId: string | null;
      }>('SELECT subject, publicKey, revoked, trust, organizationId FROM identity_device WHERE id = ?', p.keyId);
      if (!device) return undefined;
      // A host reads its owner's own keys, those of its network, and those of the people on a team its owner
      // owns: that team's host admits them, so it has to be able to check their devices.
      if (
        device.subject !== hub.subject &&
        !(await tx.get(
          'SELECT m.id FROM member m JOIN identity_hub_network n ON n.networkId = m.organizationId JOIN member owner ON owner.organizationId = n.networkId AND owner.userId = ? WHERE n.hostId = ? AND m.userId = ?',
          hub.subject,
          p.hostId,
          device.subject,
        )) &&
        !(await tx.get(
          "SELECT m.id FROM member m JOIN member owner ON owner.organizationId = m.organizationId AND owner.userId = ? AND owner.role = 'owner' WHERE m.userId = ?",
          hub.subject,
          device.subject,
        ))
      )
        return undefined;
      return {
        keyId: p.keyId,
        issuer: config.issuer,
        subject: device.subject,
        publicKey: device.publicKey,
        revoked: !!device.revoked,
        revocationEpoch: await epoch(tx, device.subject),
        trust: device.trust,
        organizationId: device.organizationId,
      };
    });
  }

  async function bumpEpoch(tx: SqliteExecutor, subject: string) {
    const next = (await epoch(tx, subject)) + 1;
    if (!Number.isSafeInteger(next)) throw new Error('Recovery epoch exhausted');
    await tx.run(
      'INSERT INTO identity_epoch VALUES (?, ?) ON CONFLICT(subject) DO UPDATE SET epoch = excluded.epoch',
      subject,
      next,
    );
    await tx.run('INSERT INTO identity_revocation (subject, createdAt, epoch) VALUES (?, ?, ?)', subject, now(), next);
    return next;
  }

  async function scheduleRecovery() {
    const next = await database.get<{ dueAt: number | null }>('SELECT MIN(dueAt) AS dueAt FROM identity_recovery');
    await ports.scheduleRecovery?.(next?.dueAt ?? undefined);
  }

  async function completeRecovery(
    tx: SqliteExecutor,
    pending: {
      id: string;
      subject: string;
      deviceId: string;
      publicKey: string;
      jkt: string;
      assurance?: IdentityProof['assurance'];
    },
    organizationId: string | null = null,
    lastActiveAt: number | null = null,
  ) {
    await bumpEpoch(tx, pending.subject);
    await insertDevice(
      tx,
      pending.subject,
      pending.deviceId,
      pending.publicKey,
      pending.jkt,
      organizationId ? 'org-admin' : 'recovered',
      organizationId,
      pending.assurance,
      null,
      null,
      lastActiveAt,
    );
    await tx.run('DELETE FROM identity_recovery WHERE subject = ?', pending.subject);
    await tx.run('DELETE FROM identity_recovery_code WHERE subject = ?', pending.subject);
    await tx.run(
      `INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ${now()}, ${now() + FEDERATION_FRESHNESS.accountPurge})`,
      crypto.randomUUID(),
      'recovery-complete',
      JSON.stringify({ subject: pending.subject }),
    );
  }

  async function recover(subject: string, proof: IdentityProof, recoveryCode?: string) {
    const publicKey = proof.publicKey ?? '';
    const action = recoveryCode === undefined ? 'recover-start' : 'recover-code';
    if (
      !verifyDeviceSignature(
        publicKey,
        'po/identity-mint/v1',
        identityProofFields(config.issuer, subject, action, proof),
        proof.signature,
      )
    )
      throw new IdentityRefusal({ status: 401, message: 'New device proof required' });
    const jkt = federationKeyThumbprint(publicKey);
    const cancelToken = secret();
    const cancelHash = await digest(cancelToken);
    // Slow code verification is outside the SQLite transaction. Recheck the exact hash inside it.
    const stored =
      recoveryCode === undefined
        ? undefined
        : await database.get<{ salt: string; hash: string }>(
            'SELECT salt, hash FROM identity_recovery_code WHERE subject = ?',
            subject,
          );
    const verified =
      stored &&
      typeof recoveryCode === 'string' &&
      recoveryCode.length <= 128 &&
      (await codeHash(recoveryCode, stored.salt)) === stored.hash;
    const result = await database.transaction(async (tx) => {
      await admit(tx, subject, action, proof, publicKey);
      if (typeof proof.deviceId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(proof.deviceId))
        throw new IdentityRefusal({ status: 400, message: 'Invalid device ID' });
      if (!(await tx.get('SELECT subject FROM identity_enrolled WHERE subject = ?', subject)))
        throw new IdentityRefusal({ status: 403, message: 'Enroll first device instead' });
      if (await tx.get('SELECT id FROM identity_device WHERE id = ?', proof.deviceId))
        throw new IdentityRefusal({ status: 409, message: 'Use a new device ID' });
      const pending = {
        id: crypto.randomUUID(),
        subject,
        deviceId: proof.deviceId,
        publicKey,
        jkt,
        assurance: proof.assurance,
      };
      if (recoveryCode !== undefined) {
        const current = await tx.get<{ hash: string }>(
          'SELECT hash FROM identity_recovery_code WHERE subject = ?',
          subject,
        );
        if (!verified || current?.hash !== stored?.hash)
          throw new IdentityRefusal({ status: 403, message: 'Invalid recovery code' });
        await completeRecovery(tx, pending, null, now());
        return { deviceId: proof.deviceId, trust: 'recovered' as const };
      }
      if (await tx.get('SELECT id FROM identity_recovery WHERE subject = ?', subject))
        throw new IdentityRefusal({ status: 409, message: 'Recovery already waiting' });
      const dueAt = now() + 72 * 60 * 60 * 1000;
      await tx.run(
        'INSERT INTO identity_recovery VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        pending.id,
        subject,
        proof.deviceId,
        publicKey,
        jkt,
        proof.assurance ?? null,
        dueAt,
        cancelHash,
      );
      // The email bearer is wrapped in the durable outbox, never stored in plaintext.
      await tx.run(
        `INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ${now()}, ${now() + FEDERATION_FRESHNESS.accountPurge})`,
        crypto.randomUUID(),
        'recovery-start',
        await symmetricEncrypt({
          key: config.jwtKeyWrap,
          data: JSON.stringify({ subject, recoveryId: pending.id, cancelToken, dueAt }),
        }),
      );
      const devices = await tx.all<{ id: string }>(
        'SELECT id FROM identity_device WHERE subject = ? AND revoked = 0',
        subject,
      );
      for (const device of devices)
        await tx.run(
          `INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ${now()}, ${now() + FEDERATION_FRESHNESS.accountPurge})`,
          crypto.randomUUID(),
          'recovery-push',
          JSON.stringify({ issuer: config.issuer, subject, deviceId: device.id, recoveryId: pending.id, dueAt }),
        );
      return { recoveryId: pending.id, deviceId: proof.deviceId, dueAt, status: 'waiting' as const };
    });
    await scheduleRecovery();
    await drainOutbox();
    return result;
  }

  async function settleDueRecovery() {
    await database.transaction(async (tx) => {
      const due = await tx.all<{
        id: string;
        subject: string;
        deviceId: string;
        publicKey: string;
        jkt: string;
        assurance?: IdentityProof['assurance'];
      }>('SELECT * FROM identity_recovery WHERE dueAt <= ?', now());
      for (const pending of due) await completeRecovery(tx, pending);
    });
    await scheduleRecovery();
  }

  async function runDueRecovery() {
    await settleDueRecovery();
    await drainOutbox();
  }

  async function cancelRecovery(subject: string | undefined, input: { cancelToken?: string; proof?: IdentityProof }) {
    const hash = typeof input.cancelToken === 'string' ? await digest(input.cancelToken) : undefined;
    await database.transaction(async (tx) => {
      let pending;
      if (hash) pending = await tx.get<{ id: string }>('SELECT id FROM identity_recovery WHERE cancelHash = ?', hash);
      else if (subject && input.proof) {
        const requesting = await tx.get<{ id: string; publicKey: string }>(
          'SELECT id, publicKey FROM identity_recovery WHERE id = ? AND subject = ? AND deviceId = ?',
          input.proof.targetDeviceId ?? '',
          subject,
          input.proof.deviceId,
        );
        const device = requesting
          ? { publicKey: requesting.publicKey, organizationId: null }
          : await trustedDevice(tx, subject, input.proof.deviceId);
        if (device.organizationId) throw new IdentityRefusal({ status: 403, message: 'Unrestricted device required' });
        await admit(tx, subject, 'cancel-recovery', input.proof, device.publicKey);
        pending = await tx.get<{ id: string }>(
          'SELECT id FROM identity_recovery WHERE id = ? AND subject = ?',
          input.proof.targetDeviceId ?? '',
          subject,
        );
      }
      if (!pending) throw new IdentityRefusal({ status: 403, message: 'Active recovery required' });
      await tx.run('DELETE FROM identity_recovery WHERE id = ?', pending.id);
    });
    await scheduleRecovery();
    return { cancelled: true };
  }

  async function adminApprove(subject: string, proof: IdentityProof) {
    const result = await database.transaction(async (tx) => {
      const device = await trustedDevice(tx, subject, proof.deviceId);
      if (device.organizationId && device.organizationId !== proof.org)
        throw new IdentityRefusal({ status: 403, message: 'Device org mismatch' });
      const role = await membership(tx, subject, proof.org);
      if (role !== 'owner' && role !== 'admin')
        throw new IdentityRefusal({ status: 403, message: 'Org admin required' });
      await admit(tx, subject, 'admin-approve', proof, device.publicKey);
      const pending = await tx.get<{
        id: string;
        subject: string;
        deviceId: string;
        publicKey: string;
        jkt: string;
        assurance?: IdentityProof['assurance'];
      }>('SELECT * FROM identity_recovery WHERE id = ?', proof.targetDeviceId ?? '');
      if (!pending) throw new IdentityRefusal({ status: 403, message: 'Signed-in pending device required' });
      await membership(tx, pending.subject, proof.org);
      await completeRecovery(tx, pending, proof.org);
      return { deviceId: pending.deviceId, trust: 'org-admin' as const, organizationId: proof.org };
    });
    await scheduleRecovery();
    await drainOutbox();
    return result;
  }

  /** The one workspace-less grant: Calendar-only, host to host, no re-delegation. Mirrors the hub's pair shape. */
  function isExactCalendarPairGrant(g: {
    workspaceId: string;
    callingHostId: string;
    targetHostId: string;
    operations: string[];
    constraints: Record<string, unknown>;
    redelegable: boolean;
  }) {
    const allowed = ['list', 'get', 'update', 'action'].map((name) => `calendar.host-pair.${name}`);
    return (
      g.workspaceId === '' &&
      g.redelegable === false &&
      g.callingHostId !== g.targetHostId &&
      Object.keys(g.constraints).length === 2 &&
      g.constraints.package === '@agimon-ai/po-calendar' &&
      g.constraints.scope === 'host-pair' &&
      g.operations.every((name) => allowed.includes(name))
    );
  }

  async function requirePairOwner(
    tx: SqliteExecutor,
    subject: string,
    org: string,
    g: { callingHostId: string; targetHostId: string },
  ) {
    for (const hostId of [g.callingHostId, g.targetHostId]) {
      const row = await tx.get<{ subject: string }>(
        'SELECT h.subject FROM identity_roster_host h JOIN member m ON m.organizationId=h.networkId AND m.userId=h.subject WHERE h.networkId=? AND h.hostId=? AND h.evicted=0',
        org,
        hostId,
      );
      if (row?.subject !== subject)
        throw new IdentityRefusal({ status: 403, message: 'Calendar pair endpoints must share the owner' });
    }
  }

  async function mint(subject: string, proof: IdentityProof, delegated: boolean) {
    // Never re-enter the database through Better Auth from a transaction callback.
    const claims = await database.transaction(async (tx) => {
      const device = await tx.get<{ publicKey: string; jkt: string; organizationId: string | null }>(
        'SELECT publicKey, jkt, organizationId FROM identity_device WHERE id = ? AND subject = ? AND revoked = 0',
        proof.deviceId,
        subject,
      );
      if (!device) throw new IdentityRefusal({ status: 401, message: 'Enrolled device required' });
      if (device.organizationId && device.organizationId !== proof.org)
        throw new IdentityRefusal({ status: 403, message: 'Device limited to another org' });
      let signingKey = device.publicKey;
      const role = await membership(tx, subject, proof.org);
      const issuedAt = Math.floor(now() / 1000);
      const [scope] = await orgClaims(tx, subject, proof.org);
      if (!scope) throw new IdentityRefusal({ status: 403, message: 'Membership required' });
      const payload: IdentityTokenClaims &
        FederationOrgClaims & {
          act?: { hostId: string; enrollmentGeneration?: number };
          grant?: string;
          revocation_epoch: number;
        } = {
        orgIncarnation: scope.orgIncarnation,
        orgRoleRevision: scope.orgRoleRevision,
        orgRevocationEpoch: scope.orgRevocationEpoch,
        revocation_epoch: await epoch(tx, subject),
        iss: config.issuer,
        sub: subject,
        aud: proof.org,
        org: proof.org,
        org_role: role,
        cnf: { jkt: device.jkt },
        iat: issuedAt,
        exp: issuedAt + 600,
        jti: crypto.randomUUID(),
      };
      if (delegated) {
        const grant = proof.grant;
        const g = grant?.payload;
        if (
          !g ||
          g.issuer !== config.issuer ||
          g.subject !== subject ||
          g.deviceKeyId !== proof.deviceId ||
          g.networkId !== proof.org ||
          g.redelegable !== false ||
          !Number.isSafeInteger(g.revocationEpoch ?? 0) ||
          (g.revocationEpoch ?? 0) < 0 ||
          (g.revocationEpoch ?? 0) !== payload.revocation_epoch ||
          !matchesScope(g, scope, true) ||
          ![g.grantId, g.callingHostId, g.targetHostId].every((id) => typeof id === 'string' && id.length > 0) ||
          typeof g.workspaceId !== 'string' ||
          !Number.isSafeInteger(g.notBefore) ||
          !Array.isArray(g.operations) ||
          !g.operations.length ||
          !g.operations.every((operation) => typeof operation === 'string' && operation.length > 0) ||
          !g.constraints ||
          typeof g.constraints !== 'object' ||
          Array.isArray(g.constraints) ||
          !Object.values(g.constraints).every(
            (value) =>
              value === null ||
              typeof value === 'string' ||
              typeof value === 'boolean' ||
              (typeof value === 'number' && Number.isFinite(value)),
          ) ||
          (g.workspaceId === '' && !isExactCalendarPairGrant(g)) ||
          !verifyEnvelope(device.publicKey, 'po/grant/v1', grant!, now()) ||
          (await tx.get('SELECT id FROM identity_revoked_grant WHERE id = ?', g.grantId))
        )
          throw new IdentityRefusal({ status: 403, message: 'Valid consent grant required' });
        if (
          (await roster.hostRemovedInTransaction(tx, proof.org, g.callingHostId, g.callingEnrollmentGeneration)) ||
          (await roster.hostRemovedInTransaction(tx, proof.org, g.targetHostId, g.targetEnrollmentGeneration))
        )
          throw new IdentityRefusal({ status: 403, message: 'Grant endpoint removed' });
        // An empty workspace is only the exact Calendar pair: both ends currently enrolled under this owner.
        if (g.workspaceId === '') await requirePairOwner(tx, subject, proof.org, g);
        const hostKey =
          (await roster.hostKeyInTransaction(tx, proof.org, g.callingHostId)) ??
          (g.workspaceId === '' ? undefined : await ports.callingHostKey?.(proof.org, g.callingHostId));
        if (!hostKey) throw new IdentityRefusal({ status: 403, message: 'Current calling-host membership required' });
        signingKey = hostKey;
        payload.cnf = {
          jkt: federationKeyThumbprint(hostKey),
        };
        payload.act = {
          hostId: g.callingHostId,
          ...(g.callingEnrollmentGeneration === undefined
            ? {}
            : { enrollmentGeneration: g.callingEnrollmentGeneration }),
        };
        payload.grant = g.grantId;
        payload.exp = Math.min(issuedAt + 3600, Math.floor(g.expiresAt / 1000));
      }
      await admit(tx, subject, delegated ? 'delegate' : 'mint', proof, signingKey);
      return payload;
    });
    const token = await auth.api.signJWT({ body: { payload: { ...claims } } });
    // Signing awaits key storage. Recheck current authority before releasing the token.
    await database.transaction(async (tx) => {
      if (
        !(await tx.get(
          'SELECT id FROM identity_device WHERE id = ? AND subject = ? AND revoked = 0',
          proof.deviceId,
          subject,
        ))
      )
        throw new IdentityRefusal({ status: 401, message: 'Device revoked' });
      if ((await epoch(tx, subject)) !== claims.revocation_epoch)
        throw new IdentityRefusal({ status: 401, message: 'Recovery changed authority' });
      if (
        (await membership(tx, subject, proof.org)) !== claims.org_role ||
        !matchesScope(claims, (await orgClaims(tx, subject, proof.org))[0])
      )
        throw new IdentityRefusal({ status: 403, message: 'Membership changed' });
      if (now() >= claims.exp * 1000 - 30_000) throw new IdentityRefusal({ status: 401, message: 'Token expired' });
      if (claims.grant) {
        const grant = proof.grant!.payload;
        if (
          (await roster.hostRemovedInTransaction(
            tx,
            proof.org,
            grant.callingHostId,
            grant.callingEnrollmentGeneration,
          )) ||
          (await roster.hostRemovedInTransaction(tx, proof.org, grant.targetHostId, grant.targetEnrollmentGeneration))
        )
          throw new IdentityRefusal({ status: 403, message: 'Grant endpoint removed' });
        if (grant.workspaceId === '') await requirePairOwner(tx, subject, proof.org, grant);
        const hostKey =
          (await roster.hostKeyInTransaction(tx, proof.org, claims.act!.hostId)) ??
          (grant.workspaceId === '' ? undefined : await ports.callingHostKey?.(proof.org, claims.act!.hostId));
        if (
          !hostKey ||
          (await tx.get('SELECT id FROM identity_revoked_grant WHERE id = ?', claims.grant)) ||
          federationKeyThumbprint(hostKey) !== claims.cnf.jkt
        )
          throw new IdentityRefusal({ status: 403, message: 'Delegation revoked' });
      }
    });
    return token;
  }

  /** Operator-only entry point. Never exposed through a session-authenticated HTTP route. */
  async function rotateIssuerKey(emergencyRemove?: string) {
    const generated = await generateExportedKeyPair({ jwks: { keyPairConfig: { alg: 'ES256' } } });
    const privateKey = JSON.stringify(
      await symmetricEncrypt({ key: config.jwtKeyWrap, data: JSON.stringify(generated.privateWebKey) }),
    );
    return database.transaction(async (tx) => {
      const adapter = poAdapter(database, tx)(options);
      // Better Auth publishes expired keys through gracePeriod and signs with the newest live key.
      const keys = await adapter.findMany<{ id: string; expiresAt?: Date; createdAt: Date }>({ model: 'jwks' });
      for (const key of keys) {
        if (key.id === emergencyRemove)
          await adapter.delete({ model: 'jwks', where: [{ field: 'id', value: key.id }] });
        else if (!key.expiresAt)
          await adapter.update({
            model: 'jwks',
            where: [{ field: 'id', value: key.id }],
            update: { expiresAt: new Date(now()) },
          });
      }
      return adapter.create<{ id: string }>({
        model: 'jwks',
        data: {
          publicKey: JSON.stringify(generated.publicWebKey),
          privateKey,
          alg: generated.alg,
          crv: generated.publicWebKey.crv,
          createdAt: new Date(Math.max(now(), ...keys.map((key) => key.createdAt.getTime() + 1))),
        },
      });
    });
  }

  async function overduePurges(time: number) {
    return database.all<{ id: string; payload: string; created_at: number; due_at: number; attempts: number }>(
      "SELECT * FROM identity_outbox WHERE kind IN ('purge','purge-account') AND due_at < ? ORDER BY due_at,id LIMIT 50",
      time,
    );
  }

  async function tombstoneOrg(tx: SqliteExecutor, org: string, receipt: FederationDeletionReceipt) {
    if (await tx.get('SELECT networkId FROM identity_deleted_org WHERE networkId=?', org)) return;
    await tx.run('INSERT INTO identity_deleted_org VALUES (?,?)', org, receipt.deletedAt);
    await tx.run(
      'INSERT INTO identity_roster_epoch VALUES (?,1) ON CONFLICT(networkId) DO UPDATE SET epoch=epoch+1',
      org,
    );
    await tx.run('UPDATE identity_roster_host SET evicted=1 WHERE networkId=?', org);
    await tx.run(
      'INSERT INTO identity_outbox (id,kind,payload,created_at,due_at) VALUES (?,?,?,?,?)',
      crypto.randomUUID(),
      'purge',
      org,
      receipt.deletedAt,
      receipt.purgeDueAt,
    );
    await tx.run(
      "DELETE FROM identity_outbox WHERE kind='materialize-workspace' AND json_extract(payload,'$.orgId')=?",
      org,
    );
    for (const table of ['member', 'invitation']) await tx.run(`DELETE FROM ${table} WHERE organizationId=?`, org);
    await tx.run('DELETE FROM identity_workspace WHERE orgId=?', org);
    for (const table of ['member_settings', 'member_avatar', 'host_visibility', 'identity_relay_member'])
      await tx.run(`DELETE FROM ${table} WHERE org=?`, org);
    await tx.run('DELETE FROM identity_personal_org WHERE organizationId=?', org);
    await tx.run('DELETE FROM first_workspace WHERE organizationId=?', org);
    await tx.run('DELETE FROM organization WHERE id=?', org);
  }

  function deletionReceipt(): FederationDeletionReceipt {
    const deletedAt = now();
    return { deletedAt, purgeDueAt: deletedAt + FEDERATION_FRESHNESS.accountPurge };
  }

  async function deleteOrganization(subject: string, org: string) {
    const receipt = deletionReceipt();
    await database.transaction(async (tx) => {
      if ((await membership(tx, subject, org)) !== 'owner')
        throw new IdentityRefusal({ status: 403, message: 'Owner required' });
      await tombstoneOrg(tx, org, receipt);
    });
    await drainOutbox();
    return { deleted: true, ...receipt };
  }

  function accountPurge(subject: string): AccountPurge {
    const url = new URL(config.issuer);
    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      typeof subject !== 'string' ||
      !subject.trim()
    )
      throw new Error('Invalid account purge target');
    return { issuer: url.origin, ...(config.issuer !== url.origin ? { rawIssuer: config.issuer } : {}), subject };
  }

  async function deleteAccount(subject: string) {
    const receipt = deletionReceipt();
    await database.transaction(async (tx) => {
      const memberships = await tx.all<{ organizationId: string; role: string }>(
        'SELECT organizationId, role FROM member WHERE userId = ?',
        subject,
      );
      const personal = await tx.get<{ organizationId: string }>(
        'SELECT organizationId FROM identity_personal_org WHERE subject = ? UNION SELECT organizationId FROM first_workspace WHERE marker = ? LIMIT 1',
        subject,
        subject,
      );
      for (const member of memberships) {
        if (member.organizationId === personal?.organizationId || !member.role.split(',').includes('owner')) continue;
        const others = await tx.get<{ n: number }>(
          'SELECT COUNT(*) AS n FROM member WHERE organizationId = ? AND userId != ?',
          member.organizationId,
          subject,
        );
        const owners = await tx.all<{ role: string }>(
          'SELECT role FROM member WHERE organizationId = ? AND userId != ?',
          member.organizationId,
          subject,
        );
        if (others!.n && !owners.some((entry) => entry.role.split(',').includes('owner')))
          throw new IdentityRefusal({ status: 409, message: 'Transfer company ownership before deletion' });
      }
      const appleAccounts = await tx.all<{ refreshToken: string | null }>(
        "SELECT refreshToken FROM account WHERE userId = ? AND providerId = 'apple'",
        subject,
      );
      const nativeApple = await tx.get<{ ciphertext: string }>(
        'SELECT ciphertext FROM identity_apple WHERE subject = ?',
        subject,
      );
      if (nativeApple) {
        const bound = JSON.parse(await symmetricDecrypt({ key: config.jwtKeyWrap, data: nativeApple.ciphertext })) as {
          issuer: string;
          subject: string;
          provider: string;
        };
        if (bound.issuer !== config.issuer || bound.subject !== subject || bound.provider !== 'apple')
          throw new Error('Apple credential context mismatch');
      }
      if (nativeApple)
        await tx.run(
          `INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ${now()}, ${now() + FEDERATION_FRESHNESS.accountPurge})`,
          crypto.randomUUID(),
          'apple-native',
          nativeApple.ciphertext,
        );
      for (const account of nativeApple ? [] : appleAccounts) {
        if (!account.refreshToken)
          throw new IdentityRefusal({ status: 409, message: 'Apple revocation credential is missing' });
        await tx.run(
          `INSERT INTO identity_outbox (id, kind, payload, created_at, due_at) VALUES (?, ?, ?, ${now()}, ${now() + FEDERATION_FRESHNESS.accountPurge})`,
          crypto.randomUUID(),
          'apple',
          account.refreshToken,
        );
      }
      if (personal) await tombstoneOrg(tx, personal.organizationId, receipt);
      await tx.run('INSERT INTO identity_revocation (subject, createdAt) VALUES (?, ?)', subject, now());
      await tx.run('DELETE FROM twoFactor WHERE userId = ?', subject);
      await tx.run(
        "DELETE FROM verification WHERE value = ? AND (identifier LIKE '2fa-%' OR identifier LIKE 'trust-device-%')",
        subject,
      );
      if (config.webPasskeys) await tx.run('DELETE FROM passkey WHERE userId = ?', subject);
      const person = await tx.get<{ email: string }>('SELECT email FROM user WHERE id = ?', subject);
      await tx.run('DELETE FROM invitation WHERE inviterId = ? OR email = ?', subject, person!.email);
      for (const purpose of ['sign-in', 'email-verification', 'forget-password'])
        await tx.run('DELETE FROM verification WHERE identifier = ?', `${purpose}-otp-${person!.email}`);
      await tx.run(
        "DELETE FROM verification WHERE CASE WHEN json_valid(value) THEN json_extract(value, '$.email') ELSE NULL END = ?",
        person!.email,
      );
      const changeEmailPrefix = `change-email-otp-${person!.email}-`;
      await tx.run(
        'DELETE FROM verification WHERE substr(identifier, 1, length(?)) = ?',
        changeEmailPrefix,
        changeEmailPrefix,
      );
      if (enterpriseSso) await tx.run('DELETE FROM ssoProvider WHERE userId = ?', subject);
      for (const table of ['session', 'account', 'member'])
        await tx.run(`DELETE FROM ${table} WHERE userId = ?`, subject);
      await tx.run(
        'DELETE FROM identity_hub_network WHERE hostId IN (SELECT hostId FROM identity_hub WHERE subject = ?)',
        subject,
      );
      for (const table of [
        'identity_device',
        'identity_nonce',
        'identity_enrolled',
        'identity_apple',
        'identity_epoch',
        'identity_recovery_code',
        'identity_recovery',
        'identity_hub',
        'identity_approval',
        'identity_relay_member',
      ])
        await tx.run(`DELETE FROM ${table} WHERE subject = ?`, subject);
      if (personal) {
        await tx.run(
          "DELETE FROM identity_outbox WHERE kind = 'materialize-workspace' AND json_extract(payload, '$.orgId') = ?",
          personal.organizationId,
        );
        await tx.run('DELETE FROM identity_workspace WHERE orgId = ?', personal.organizationId);
      }
      await tx.run('DELETE FROM identity_personal_org WHERE issuer = ? AND subject = ?', config.issuer, subject);
      await tx.run('DELETE FROM first_workspace WHERE marker = ?', subject);
      await tx.run(
        'INSERT INTO identity_outbox (id,kind,payload,created_at,due_at) VALUES (?,?,?,?,?)',
        crypto.randomUUID(),
        'purge-account',
        JSON.stringify(accountPurge(subject)),
        receipt.deletedAt,
        receipt.purgeDueAt,
      );
      await tx.run('DELETE FROM user WHERE id = ?', subject);
    });
    await drainOutbox();
    return receipt;
  }

  async function deliverJob(id: string, payload: string, consumer: (payload: string) => Promise<void>) {
    await database.run('UPDATE identity_outbox SET attempts=attempts+1 WHERE id=?', id);
    try {
      await consumer(payload);
      await database.run('DELETE FROM identity_outbox WHERE id=?', id);
    } catch (error) {
      // Never persist exception text: consumers handle wrapped credentials and recovery links.
      await database.run(
        "UPDATE identity_outbox SET next_attempt_at=? + min(3600000,1000 * (1 << min(attempts-1,12))),last_error='delivery-failed' WHERE id=?",
        now(),
        id,
      );
      throw error;
    }
  }

  async function confirmPurge(delivery: Promise<PurgeResult>) {
    const result = await delivery;
    if (result?.status !== 'complete' || typeof result.receipt !== 'string' || !result.receipt.trim())
      throw new Error('Purge not confirmed');
  }

  async function expireBarriers() {
    // Expiry does not depend on a remote ACK or on completing a separate data cleanup.
    await database.run(
      "UPDATE revocation_barriers SET state='effective' WHERE state='draining' AND max_lease_expires_at<=?",
      now(),
    );
  }

  // Requests may drain while the scoped startup worker is delivering a slow job.
  const delivering = new Set<string>();
  async function drainOutbox(revocationsOnly = false) {
    if (!revocationsOnly) {
      for (const job of await overduePurges(now())) ports.reportOverduePurge?.(job);
    }
    await expireBarriers();
    const jobs = await database.all<{ id: string; kind: string; payload: string }>(
      'SELECT id,kind,payload FROM identity_outbox WHERE ' +
        (revocationsOnly ? "kind='revoke-member' AND " : '') +
        'next_attempt_at<=? ORDER BY next_attempt_at,id LIMIT 50',
      now(),
    );
    const failures: string[] = [];
    for (const job of jobs) {
      const nativeRevoke = apple
        ? async (ciphertext: string) => {
            const data = JSON.parse(await symmetricDecrypt({ key: config.jwtKeyWrap, data: ciphertext })) as {
              issuer: string;
              provider: string;
              refreshToken: string;
            };
            if (data.issuer !== config.issuer || data.provider !== 'apple')
              throw new Error('Apple revocation context mismatch');
            await apple.revoke(data.refreshToken);
          }
        : undefined;
      const webRevoke = apple
        ? async (ciphertext: string) =>
            apple.revoke(await symmetricDecrypt({ key: config.jwtKeyWrap, data: ciphertext }))
        : undefined;
      const recoveryConsumer = job.kind.startsWith('recovery-')
        ? async (payload: string) => {
            if (job.kind === 'recovery-push') {
              const notice = JSON.parse(payload) as { recoveryId: string };
              if (!(await database.get('SELECT id FROM identity_recovery WHERE id = ?', notice.recoveryId))) return;
              if (!ports.notifyTrustedDevice) throw new Error('Recovery notifier unavailable');
              await ports.notifyTrustedDevice(JSON.parse(payload));
              return;
            }
            const data = JSON.parse(
              job.kind === 'recovery-start'
                ? await symmetricDecrypt({ key: config.jwtKeyWrap, data: payload })
                : payload,
            ) as { subject: string; cancelToken?: string; recoveryId?: string };
            // A cancelled request must not send a stale start notice on retry.
            if (
              job.kind === 'recovery-start' &&
              !(await database.get('SELECT id FROM identity_recovery WHERE id = ?', data.recoveryId!))
            )
              return;
            const person = await database.get<{ email: string }>('SELECT email FROM user WHERE id = ?', data.subject);
            if (!person) return;
            await ports.email.send({
              to: person.email,
              subject: job.kind === 'recovery-start' ? 'Po recovery started' : 'Po recovery completed',
              text:
                job.kind === 'recovery-start'
                  ? `A new device requested recovery. Recovery waits 72 hours. Cancel: ${config.issuer}/api/auth/devices/recovery/cancel?token=${encodeURIComponent(data.cancelToken!)}`
                  : 'Your Po device recovery completed. Previous grants have been revoked.',
            });
          }
        : undefined;
      const revokeConsumer =
        job.kind === 'revoke-member'
          ? (payload: string) => deliverRevocation(database, now, ports, payload)
          : undefined;
      const purgeConsumer =
        job.kind === 'purge' && ports.purgePersonalOrg
          ? (org: string) => confirmPurge(ports.purgePersonalOrg!(org))
          : job.kind === 'purge-account' && ports.purgeAccount
            ? (payload: string) => {
                const saved = JSON.parse(payload) as AccountPurge;
                const target = accountPurge(saved.subject);
                if (saved.issuer !== target.issuer || saved.rawIssuer !== target.rawIssuer)
                  throw new Error('Account purge issuer mismatch');
                return confirmPurge(ports.purgeAccount!(target));
              }
            : undefined;
      const consumer =
        purgeConsumer ??
        revokeConsumer ??
        recoveryConsumer ??
        (job.kind === 'apple-native'
          ? nativeRevoke
          : job.kind === 'apple'
            ? (ports.revokeAppleToken ?? webRevoke)
            : job.kind === 'materialize-workspace'
              ? ports.materializeWorkspace &&
                ((payload: string) => ports.materializeWorkspace!(JSON.parse(payload) as IdentityWorkspaceAllocation))
              : undefined);
      if (!consumer) {
        await database.run(
          "UPDATE identity_outbox SET next_attempt_at=?,last_error='consumer-unavailable' WHERE id=?",
          now() + 60000,
          job.id,
        );
        continue;
      }
      if (delivering.has(job.id)) continue;
      delivering.add(job.id);
      try {
        if (!(await database.get('SELECT id FROM identity_outbox WHERE id=? AND next_attempt_at<=?', job.id, now())))
          continue;
        await deliverJob(job.id, job.payload, consumer);
      } catch {
        failures.push(job.id);
      } finally {
        delivering.delete(job.id);
      }
    }
    return {
      pending: (await database.get<{ n: number }>('SELECT count(*) AS n FROM identity_outbox'))!.n,
      failed: failures,
    };
  }

  async function readBody(request: Request, json = true): Promise<unknown> {
    const text = new TextDecoder().decode(await readBytes(request, 16_384));
    return json ? (JSON.parse(text) as unknown) : text;
  }

  async function readBytes(request: Request, limit: number): Promise<Uint8Array> {
    const reader = request.body?.getReader();
    if (!reader) throw new IdentityRefusal({ status: 400, message: 'JSON body required' });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new IdentityRefusal({ status: 413, message: 'Identity body too large' });
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  /**
   * Caller of an issuer route: a C1 identity token bound to a current device, or a Better Auth session
   * cookie. Cookie writes also need `x-po-csrf: 1`, which a cross-site form cannot send.
   */
  async function requestSubject(request: Request, audience?: string, mutating = false): Promise<string> {
    const origin = request.headers.get('origin');
    if (origin && origin !== config.issuer && origin !== 'po://')
      throw new IdentityRefusal({ status: 403, message: 'Invalid origin' });
    const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
    if (!token) {
      if (mutating && request.headers.get('x-po-csrf') !== '1')
        throw new IdentityRefusal({ status: 403, message: 'CSRF header required' });
      const subject = (await auth.api.getSession({ headers: request.headers }))?.user.id;
      if (!subject) throw new IdentityRefusal({ status: 401, message: 'Sign in required' });
      return subject;
    }
    try {
      const jwks = await auth.api.getJwks();
      const { payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
        issuer: config.issuer,
        ...(audience === undefined ? {} : { audience }),
        algorithms: ['ES256'],
        currentDate: new Date(now() + 30_000),
      });
      if (typeof payload.sub !== 'string' || payload.act || typeof payload.org !== 'string')
        throw new Error('Identity token required');
      const cnf = payload.cnf as { jkt?: string } | undefined;
      const device = await database.get<{ id: string }>(
        'SELECT id FROM identity_device WHERE subject=? AND jkt=? AND revoked=0 AND (organizationId IS NULL OR organizationId=?)',
        payload.sub,
        cnf?.jkt ?? '',
        payload.org,
      );
      if (!device || (payload.revocation_epoch ?? 0) !== (await epoch(database, payload.sub)))
        throw new Error('Device revoked');
      await orgRole(payload.sub, payload.org);
      if (!matchesScope(payload, (await orgClaims(database, payload.sub, payload.org))[0]))
        throw new Error('Membership changed');
      return payload.sub;
    } catch {
      throw new IdentityRefusal({ status: 401, message: 'Current identity token required' });
    }
  }

  /**
   * Who these headers sign in, the teams they belong to and the one this session acts in: its active team while
   * they are still a member there, else their only team. Null when signed out.
   */
  async function signedIn(headers: Headers): Promise<AuthSession | null> {
    return (await verifiedSession(headers))?.account ?? null;
  }
  async function verifiedSession(headers: Headers) {
    const found = await auth.api.getSession({ headers });
    if (!found) return null;
    const orgs = await database.all<AuthTeam>(
      'SELECT m.organizationId AS org, o.name AS name, m.role AS role FROM member m JOIN organization o ON o.id = m.organizationId WHERE m.userId = ? ORDER BY m.createdAt',
      found.user.id,
    );
    const active = (found.session as { activeOrganizationId?: unknown }).activeOrganizationId;
    const chosen = orgs.find((team) => team.org === active) ?? (orgs.length === 1 ? orgs[0] : undefined);
    return {
      sessionId: found.session.id,
      account: {
        userId: found.user.id,
        email: found.user.email,
        name: found.user.name,
        org: chosen?.org ?? null,
        orgName: chosen?.name ?? null,
        role: chosen?.role ?? null,
        needsOrg: chosen ? null : orgs.length === 0 ? 'create' : 'choose',
        orgs,
      } satisfies AuthSession,
    };
  }

  async function bootstrap(headers: Headers): Promise<AuthBootstrap> {
    const mailed = config.emailConfigured !== false;
    return {
      version: 1,
      issuer: config.issuer,
      authBasePath: AUTH_BASE_PATH,
      methods: {
        emailPassword: !!config.emailPassword,
        magicLink: mailed,
        emailOtp: mailed,
        emailConfigured: mailed,
        deviceSignIn: !!config.deviceSignIn,
        providers: Object.keys(socialProviders).filter(
          (id) => socialProviders[id as keyof typeof socialProviders] !== undefined,
        ),
      },
      session: await signedIn(headers),
      cloud: config.cloud !== false,
    };
  }

  /**
   * The first account on a host with no mail. `issue` returns a fresh one-time link token while nobody has an account,
   * so each restart prints a new one; `claim` spends it once, before it expires, and only while there is still no
   * account. The owner's address counts as confirmed, since no confirmation mail could reach it, and they then sign in
   * with their password. Tokens live only in memory, so a restart invalidates every earlier link.
   */
  const ownerTokens = new Map<string, number>();
  const sha256 = async (value: string) =>
    Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
  const hasAccounts = async () => (await database.get('SELECT id FROM user LIMIT 1')) !== undefined;
  const ownerBootstrap = {
    async issue(): Promise<string | undefined> {
      ownerTokens.clear();
      if (!config.emailPassword || (await hasAccounts())) return undefined;
      const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) =>
        byte.toString(16).padStart(2, '0'),
      ).join('');
      ownerTokens.set(await sha256(token), now() + OWNER_BOOTSTRAP_TTL_MS);
      return token;
    },
    async claim(input: { token: string; email: string; name: string; password: string }): Promise<boolean> {
      const key = await sha256(input.token);
      const expires = ownerTokens.get(key);
      // Spent before any await below, so two racing claims cannot both pass.
      ownerTokens.delete(key);
      if (expires === undefined || expires <= now() || (await hasAccounts())) return false;
      ownerTokens.clear();
      const context = await auth.$context;
      const user = await context.internalAdapter.createUser(
        {
          email: input.email.toLowerCase(),
          name: input.name,
          emailVerified: true,
        },
        { method: 'email-password' },
      );
      await context.internalAdapter.linkAccount({
        userId: user.id,
        providerId: 'credential',
        accountId: user.id,
        password: await context.password.hash(input.password),
      });
      return true;
    },
  };

  async function ownerBootstrapRoute(request: Request): Promise<Response> {
    const noStore = { 'cache-control': 'no-store' };
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: noStore });
    if (request.headers.get('origin') !== config.issuer)
      return Response.json({ error: 'Invalid origin' }, { status: 403, headers: noStore });
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const field = (name: string) => (typeof body?.[name] === 'string' ? (body[name] as string).trim() : '');
    const token = field('token');
    const email = field('email');
    const name = field('name') || email.split('@')[0] || '';
    const password = typeof body?.password === 'string' ? body.password : '';
    if (
      !/^[0-9a-f]{64}$/u.test(token) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email) ||
      email.length > 254 ||
      name.length > 64 ||
      password.length < 8 ||
      password.length > 128
    )
      return Response.json(
        { code: 'INVALID_OWNER_REQUEST', error: 'Invalid owner account' },
        { status: 400, headers: noStore },
      );
    if (!(await ownerBootstrap.claim({ token, email, name, password })))
      return Response.json(
        { code: 'OWNER_LINK_INVALID', error: 'This link has expired or was already used' },
        { status: 410, headers: noStore },
      );
    return Response.json({ ok: true }, { headers: noStore });
  }

  /**
   * Removing a relay host needs the signed-in session (never a bearer or device code), this issuer as Origin and the
   * CSRF header. Linking is Better Auth's device authorization (`privateRelayDeviceGrant`).
   */
  async function relayUnlinkRoute(request: Request): Promise<Response> {
    const headers = { 'cache-control': 'no-store' };
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    try {
      if (request.headers.get('origin') !== new URL(config.issuer).origin)
        throw new RelayLinkRefusal({ status: 403, message: 'Invalid origin' });
      if (request.headers.get('x-po-csrf') !== '1')
        throw new RelayLinkRefusal({ status: 403, message: 'CSRF header required' });
      const found = await auth.api.getSession({
        headers: new Headers({ cookie: request.headers.get('cookie') ?? '' }),
      });
      if (!found) throw new RelayLinkRefusal({ status: 401, message: 'Sign in required' });
      const session: RelayLinkSession = {
        userId: found.user.id,
        sessionId: found.session.id,
        activeOrg: (found.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null,
      };
      return Response.json(await relayMembers.unlink(session, await readBody(request)), { headers });
    } catch (error) {
      if (error instanceof RelayLinkRefusal || error instanceof IdentityRefusal)
        return Response.json({ error: error.message }, { status: error.status, headers });
      if (error instanceof SyntaxError || error instanceof TypeError)
        return Response.json({ error: 'Invalid private relay request' }, { status: 400, headers });
      throw error;
    }
  }

  /** Recheck the same member and team at link lookup, including the sole-team fallback used by the gateway. */
  async function relaySessionFromCookie(cookie: string, expected?: Pick<AuthSession, 'org' | 'userId'>) {
    if (typeof cookie !== 'string' || !cookie) return undefined;
    const verified = await verifiedSession(new Headers({ cookie }));
    const found = verified?.account;
    if (!verified || !found?.org || (expected && (expected.org !== found.org || expected.userId !== found.userId)))
      return undefined;
    return {
      userId: found.userId,
      activeOrg: found.org,
      deviceAdmissionId: await digest(
        JSON.stringify(['relay-v1', config.issuer, found.org, found.userId, verified.sessionId]),
      ),
    };
  }

  async function privateRelayLinkedHosts(cookie: string, expected?: Pick<AuthSession, 'org' | 'userId'>) {
    const session = await relaySessionFromCookie(cookie, expected);
    return session ? relayMembers.listLinked(session) : [];
  }

  async function privateRelayLinkedHost(
    cookie: string,
    hostId: string,
    expected?: Pick<AuthSession, 'org' | 'userId'>,
  ) {
    const session = await relaySessionFromCookie(cookie, expected);
    return session ? relayMembers.findLinked(session, hostId) : undefined;
  }

  async function fetchHandler(request: Request): Promise<Response> {
    const hint = request.headers.get('x-po-org-location-hint');
    let path: string;
    try {
      path = decodeURIComponent(new URL(request.url).pathname).replace(/\/+$/, '');
    } catch {
      return new Response('Invalid path', { status: 400 });
    }
    if (path === '/api/auth/roster-metadata' && request.method === 'GET')
      return Response.json(
        { issuer: config.issuer, rosterPublicKey: roster.rosterIssuerPublicKey() },
        { headers: { 'cache-control': 'no-store' } },
      );
    if (path.startsWith('/api/networks/')) {
      try {
        const match = /^\/api\/networks\/([^/]+)\/(roster|hosts|changes)$/.exec(path);
        const own = path === '/api/networks/own-hub-link';
        const remove = path === '/api/networks/remove-hub';
        if (path === '/api/networks/hub-removal-receipt' && request.method === 'GET')
          return Response.json(await roster.removalReceiptFromHost(request), {
            headers: { 'cache-control': 'no-store' },
          });
        const visible = /^\/api\/networks\/([^/]+)\/hosts\/visible$/.exec(path);
        const visibility = /^\/api\/networks\/([^/]+)\/hosts\/([^/]+)\/visibility$/.exec(path);
        if (visible && request.method === 'GET')
          return Response.json(await globalTier.visibleHosts(await requestSubject(request, visible[1]), visible[1]!), {
            headers: { 'cache-control': 'no-store' },
          });
        if (visibility && request.method === 'PUT') {
          const subject = await requestSubject(request, visibility[1], true);
          const body = (await readBody(request)) as { visibility?: unknown; authorization?: unknown } | null;
          return Response.json(
            await globalTier.setHostVisibility(
              subject,
              visibility[1]!,
              visibility[2]!,
              body?.visibility,
              body?.authorization,
            ),
          );
        }
        if (visible || visibility) return new Response('Method not allowed', { status: 405 });
        if (!match && !own && !remove) return new Response('not found', { status: 404 });
        if (match?.[2] === 'roster' && request.method === 'GET' && request.headers.has(ROSTER_PROOF_HEADER))
          return Response.json(await roster.rosterFromHost(request, match[1]), {
            headers: { 'cache-control': 'no-store' },
          });
        const subject = await requestSubject(request, match?.[1]);
        if (own && request.method === 'POST') return Response.json({ networkId: await personalOrg(subject, hint) });
        if (remove && request.method === 'POST')
          return Response.json(await roster.removeHub(subject, await readBody(request)), {
            headers: { 'cache-control': 'no-store' },
          });
        // Member callers read a view without other members' private hosts; host proofs read in full above.
        if (match?.[2] === 'roster' && request.method === 'GET')
          return Response.json(
            await globalTier.memberRosterView(subject, match[1], await roster.networkRoster(subject, match[1])),
            { headers: { 'cache-control': 'no-store' } },
          );
        if (match && request.method === 'POST') {
          const body = (await readBody(request)) as { entry?: unknown; change?: unknown };
          if (match[2] === 'hosts')
            return Response.json(
              await globalTier.memberRosterView(
                subject,
                match[1],
                await roster.registerRosterHost(subject, match[1], body?.entry),
              ),
            );
          if (match[2] === 'changes')
            return Response.json(
              await globalTier.memberRosterView(
                subject,
                match[1],
                await roster.registerRosterChange(subject, match[1], body?.change),
              ),
            );
        }
        return new Response('Method not allowed', { status: 405 });
      } catch (error) {
        if (error instanceof IdentityRefusal || error instanceof RosterRefusal || error instanceof GlobalTierRefusal)
          return Response.json({ error: error.message }, { status: error.status });
        if (error instanceof SyntaxError || error instanceof TypeError)
          return Response.json({ error: 'Invalid roster request' }, { status: 400 });
        throw error;
      }
    }
    if (path === '/api/auth/private-relay/link/unlink') return relayUnlinkRoute(request);
    if (path === '/api/auth/account-status' && request.method === 'GET') {
      const origin = request.headers.get('origin');
      if (origin && origin !== config.issuer && origin !== 'po://')
        return Response.json({ signedIn: false }, { status: 403, headers: { 'cache-control': 'no-store' } });
      const session = await auth.api.getSession({ headers: request.headers });
      return Response.json(
        session
          ? {
              signedIn: true,
              issuer: config.issuer,
              email: session.user.email,
              org: await personalOrg(session.user.id, hint),
            }
          : { signedIn: false },
        { status: session ? 200 : 401, headers: { 'cache-control': 'no-store' } },
      );
    }
    if (path === '/api/account/profile' || path === '/api/account/profile/avatar') {
      const headers = { 'cache-control': 'private, no-store', vary: 'Cookie, x-po-org' };
      try {
        const org = new URL(request.url).searchParams.get('org') ?? '';
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(org))
          throw new IdentityRefusal({ status: 400, message: 'Organization required' });
        const subject = await requestSubject(request, org, request.method !== 'GET');
        if (request.method === 'GET' && path === '/api/account/profile')
          return Response.json(await globalTier.readMemberProfile(subject, org), { headers });
        if (request.method !== 'PUT') return new Response('Method not allowed', { status: 405, headers });
        const raw = await readBytes(request, Math.ceil(MEMBER_AVATAR_MAX_BYTES / 3) * 4 + 4096);
        const body: unknown = JSON.parse(new TextDecoder().decode(raw));
        if (!body || typeof body !== 'object' || Array.isArray(body))
          throw new IdentityRefusal({ status: 400, message: 'Invalid profile' });
        const values = body as Record<string, unknown>;
        if (path === '/api/account/profile')
          return Response.json(await globalTier.writeMemberProfile(subject, org, values), { headers });
        await globalTier.checkMemberProfile(subject, org, values);
        const hash = values.expectedHash as string;
        if (values.avatar === null) await globalTier.deleteMemberAvatar(subject, org, hash);
        else {
          const match =
            typeof values.avatar === 'string' &&
            /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(values.avatar);
          if (!match) throw new IdentityRefusal({ status: 415, message: 'Avatar must be a PNG, JPEG or WebP image' });
          const decoded = Base64.decodeLenient(match[2]!);
          if (Result.isFailure(decoded)) throw new IdentityRefusal({ status: 415, message: 'Invalid avatar encoding' });
          const bytes = decoded.success;
          await globalTier.writeMemberAvatar(subject, org, match[1]!, bytes, hash);
        }
        return Response.json(await globalTier.readMemberProfile(subject, org), { headers });
      } catch (error) {
        if (error instanceof IdentityRefusal || error instanceof GlobalTierRefusal)
          return Response.json({ error: error.message }, { status: error.status, headers });
        if (error instanceof SyntaxError) return Response.json({ error: 'Invalid profile' }, { status: 400, headers });
        throw error;
      }
    }
    if (path === '/api/account/avatar') {
      try {
        const org = new URL(request.url).searchParams.get('org') ?? '';
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(org))
          throw new IdentityRefusal({ status: 400, message: 'Organization required' });
        const headers = { 'cache-control': 'private, no-store' };
        if (request.method === 'GET') {
          const avatar = await globalTier.readMemberAvatar(await requestSubject(request, org), org);
          if (!avatar) return new Response(null, { status: 404, headers });
          return new Response(avatar.bytes, {
            headers: {
              ...headers,
              'content-type': avatar.type,
              'x-content-type-options': 'nosniff',
              'content-security-policy': "default-src 'none'; sandbox",
            },
          });
        }
        if (request.method === 'PUT') {
          const subject = await requestSubject(request, org, true);
          const bytes = await readBytes(request, MEMBER_AVATAR_MAX_BYTES);
          const type = request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() ?? '';
          return Response.json(await globalTier.writeMemberAvatar(subject, org, type, bytes), { headers });
        }
        if (request.method === 'DELETE') {
          await globalTier.deleteMemberAvatar(await requestSubject(request, org, true), org);
          return new Response(null, { status: 204, headers });
        }
        return new Response('Method not allowed', { status: 405 });
      } catch (error) {
        if (error instanceof IdentityRefusal || error instanceof GlobalTierRefusal)
          return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    }
    if (path === '/api/account/settings') {
      try {
        const query = new URL(request.url).searchParams;
        const org = query.get('org') ?? '';
        if (!/^[a-zA-Z0-9_-]{1,128}$/.test(org))
          throw new IdentityRefusal({ status: 400, message: 'Organization required' });
        const headers = { 'cache-control': 'no-store' };
        if (request.method === 'GET') {
          const subject = await requestSubject(request, org);
          return Response.json(
            {
              ...(await globalTier.readMemberSettings(subject, org)),
              memberId: await globalTier.memberProfileId(subject, org),
            },
            { headers },
          );
        }
        if (request.method === 'PUT') {
          const subject = await requestSubject(request, org, true);
          const expectedHash = query.get('expectedHash');
          if (!expectedHash) throw new IdentityRefusal({ status: 428, message: 'expectedHash required' });
          const expectedMemberId = query.get('expectedMemberId');
          if (!expectedMemberId) throw new IdentityRefusal({ status: 428, message: 'expectedMemberId required' });
          await orgRole(subject, org);
          if (expectedMemberId !== (await globalTier.memberProfileId(subject, org)))
            throw new IdentityRefusal({ status: 409, message: 'Signed-in membership changed' });
          const yaml = (await readBody(request, false)) as string;
          return Response.json(await globalTier.writeMemberSettings(subject, org, yaml, expectedHash), { headers });
        }
        return new Response('Method not allowed', { status: 405 });
      } catch (error) {
        if (error instanceof IdentityRefusal || error instanceof GlobalTierRefusal)
          return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    }
    if (!path.startsWith('/api/auth/')) return new Response('not found', { status: 404 });
    // Better Auth's session-only JWT endpoint must not bypass device-bound C1/C2 minting.
    if (path.replace(/\/+$/, '') === '/api/auth/token')
      return new Response('Device signature required', { status: 401 });
    if (path === IDENTITY_DEVICE_KEY_PATH && request.method === 'POST') {
      const headers = { 'cache-control': 'no-store' };
      let body: IdentityDeviceKeyRequest;
      try {
        body = (await readBody(request)) as IdentityDeviceKeyRequest;
      } catch {
        // Parse, size and proof refusals deliberately share the same non-enumerating response.
        return Response.json({ error: 'Not found' }, { status: 404, headers });
      }
      const result = await deviceKeyLookup(body);
      return result
        ? Response.json(result, { headers })
        : Response.json({ error: 'Not found' }, { status: 404, headers });
    }
    if (path === '/api/auth/revocations' && request.method === 'GET') {
      const sequence = Number(new URL(request.url).searchParams.get('after') ?? '0');
      if (!Number.isSafeInteger(sequence) || sequence < 0) return new Response('Invalid cursor', { status: 400 });
      return Response.json(
        await database.all(
          'SELECT * FROM identity_revocation WHERE sequence > ? ORDER BY sequence LIMIT 1000',
          sequence,
        ),
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    if (path === '/api/auth/sign-in/social' && request.method === 'POST') {
      let parsed: unknown;
      try {
        parsed = await readBody(request);
      } catch (error) {
        return Response.json(
          { error: 'Invalid identity request' },
          { status: error instanceof IdentityRefusal ? error.status : 400 },
        );
      }
      request = new Request(request, { method: 'POST', body: JSON.stringify(parsed) });
      const body = parsed as {
        provider?: string;
        idToken?: { token: string; nonce?: string };
        authorizationCode?: string;
      };
      if (!body || typeof body !== 'object')
        return Response.json({ error: 'Invalid identity request' }, { status: 400 });
      if (body.provider === 'apple' && body.idToken) {
        if (!apple || !body.authorizationCode || !body.idToken.nonce)
          return Response.json({ error: 'Apple authorization code and nonce required' }, { status: 400 });
        try {
          const credential = await apple.exchangeNative(body.idToken.token, body.idToken.nonce, body.authorizationCode);
          const response = await auth.handler(request);
          if (!response.ok) return response;
          const result = (await response.clone().json()) as { user: { id: string }; twoFactorRedirect?: boolean };
          if (result.twoFactorRedirect) return response;
          const account = await database.get<{ accountId: string }>(
            "SELECT accountId FROM account WHERE userId = ? AND providerId = 'apple'",
            result.user.id,
          );
          if (account?.accountId !== credential.subject) throw new Error('Apple account mismatch');
          const ciphertext = await symmetricEncrypt({
            key: config.jwtKeyWrap,
            data: JSON.stringify({
              issuer: config.issuer,
              subject: result.user.id,
              provider: 'apple',
              refreshToken: credential.refreshToken,
            }),
          });
          await database.run(
            'INSERT INTO identity_apple VALUES (?, ?) ON CONFLICT(subject) DO UPDATE SET ciphertext = excluded.ciphertext',
            result.user.id,
            ciphertext,
          );
          return response;
        } catch {
          return Response.json({ error: 'Apple authorization failed' }, { status: 401 });
        }
      }
    }
    if (path === OWNER_BOOTSTRAP_PATH) return ownerBootstrapRoute(request);
    if (path === AUTH_BOOTSTRAP_PATH && request.method === 'GET') {
      const origin = request.headers.get('origin');
      if (origin && origin !== config.issuer && origin !== 'po://')
        return Response.json({ error: 'Invalid origin' }, { status: 403, headers: { 'cache-control': 'no-store' } });
      return Response.json(await bootstrap(request.headers), { headers: { 'cache-control': 'no-store' } });
    }
    if (path === '/api/auth/providers' && request.method === 'GET')
      return Response.json(
        {
          providers: Object.keys(socialProviders).filter(
            (id) => socialProviders[id as keyof typeof socialProviders] !== undefined,
          ),
          emailOtp: options.plugins.some((plugin) => plugin.id === 'email-otp'),
        },
        { headers: { 'cache-control': 'no-store' } },
      );
    const action = path.slice('/api/auth/'.length);
    if (
      request.method === 'POST' &&
      [
        'organization/create',
        'organization/remove-member',
        'organization/update-member-role',
        'organization/leave',
      ].includes(action)
    ) {
      const response = await auth.handler(request);
      if (!response.ok) return response;
      const data = (await response.clone().json()) as {
        id: string;
        organizationId: string;
        userId: string;
        member?: { organizationId: string; userId: string };
      };
      // Better Auth's afterCreateOrganization hook receives no request. Persist the trusted hint here instead.
      if (action === 'organization/create') {
        await authority.orgLocationHint(data.id, hint);
        return response;
      }
      const member = data.member ?? data;
      const barrier = await database.get<{ state: string; effectiveBy: number }>(
        'SELECT b.state,b.max_lease_expires_at AS effectiveBy FROM identity_org_revocation r JOIN revocation_barriers b ON b.id=r.id WHERE r.organizationId=? AND r.subject=? ORDER BY r.id DESC LIMIT 1',
        member.organizationId,
        member.userId,
      );
      return barrier ? Response.json({ ...data, ...barrier }, { headers: response.headers }) : response;
    }
    if (
      ![
        'devices',
        'devices/approval',
        'devices/approval/request',
        'devices/approval/reject',
        'devices/recovery/rotate',
        'devices/enroll',
        'hubs/claim',
        'devices/recovery/code',
        'devices/recovery/start',
        'devices/recovery/cancel',
        'devices/recovery/admin-approve',
        'devices/revoke',
        'identity-token',
        'delegated-token',
        'personal-org',
        'delete-account',
        'organization/delete',
      ].includes(action)
    )
      return auth.handler(request);
    if (action === 'devices/approval' && request.method === 'GET') {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return new Response('Sign in required', { status: 401 });
      try {
        return Response.json(
          await approvalStatus(session.user.id, new URL(request.url).searchParams.get('code') ?? ''),
          { headers: { 'cache-control': 'no-store' } },
        );
      } catch (error) {
        if (error instanceof IdentityRefusal) return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    }
    if (action === 'devices' && request.method === 'GET') {
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) return new Response('Sign in required', { status: 401 });
      const devices = await database.all<{
        deviceId: string;
        publicKey: string;
        trust: string;
        organizationId: string | null;
        revoked: number;
        assurance: 'hardware' | 'software' | null;
        name: string | null;
        model: string | null;
        lastActiveAt: number | null;
      }>(
        'SELECT id AS deviceId, publicKey, trust, organizationId, revoked, assurance, name, model, lastActiveAt FROM identity_device WHERE subject = ?',
        session.user.id,
      );
      const pending = await database.get<{ recoveryId: string; deviceId: string; dueAt: number }>(
        'SELECT id AS recoveryId, deviceId, dueAt FROM identity_recovery WHERE subject = ?',
        session.user.id,
      );
      const revocationEpoch = await epoch(database, session.user.id);
      return Response.json(
        {
          orgClaims: await orgClaims(database, session.user.id),
          hasEnrolled: !!(await database.get(
            'SELECT subject FROM identity_enrolled WHERE subject = ?',
            session.user.id,
          )),
          recoveryCodeCreatedAt:
            (
              await database.get<{ createdAt: number | null }>(
                'SELECT createdAt FROM identity_recovery_code WHERE subject = ?',
                session.user.id,
              )
            )?.createdAt ?? null,
          devices: devices.map((d) => ({ ...d, revoked: !!d.revoked, revocationEpoch })),
          ...(pending ? { pendingRecovery: { ...pending, status: 'waiting' } } : {}),
        },
        { headers: { 'cache-control': 'no-store' } },
      );
    }
    if (action === 'devices/recovery/cancel' && request.method === 'GET') {
      // GET displays confirmation, never mutates trust (email scanners follow links).
      const token = new URL(request.url).searchParams.get('token') ?? '';
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) return new Response('Invalid cancel link', { status: 400 });
      return new Response(
        `<form method="post"><input type="hidden" name="cancelToken" value="${token}"><button>Cancel recovery</button></form>`,
        {
          headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'",
          },
        },
      );
    }
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
    const origin = request.headers.get('origin');
    if (origin && origin !== config.issuer && origin !== 'po://')
      return new Response('Invalid origin', { status: 403 });
    try {
      if (action === 'delegated-token') {
        const proof = (await readBody(request)) as IdentityProof;
        const subject = proof.grant?.payload.subject;
        if (!subject) throw new IdentityRefusal({ status: 403, message: 'Consent grant required' });
        return Response.json(await mint(subject, proof, true));
      }
      if (action === 'devices/recovery/cancel') {
        let input: { cancelToken?: string; proof?: IdentityProof };
        if (request.headers.get('content-type')?.startsWith('application/x-www-form-urlencoded')) {
          const length = Number(request.headers.get('content-length') ?? 0);
          if (length > 1024) throw new IdentityRefusal({ status: 413, message: 'Cancel body too large' });
          const text = (await readBody(request, false)) as string;
          if (text.length > 1024) throw new IdentityRefusal({ status: 413, message: 'Cancel body too large' });
          input = { cancelToken: new URLSearchParams(text).get('cancelToken') ?? '' };
        } else input = (await readBody(request)) as typeof input;
        const signedIn = input.proof ? await auth.api.getSession({ headers: request.headers }) : null;
        return Response.json(await cancelRecovery(signedIn?.user.id, input));
      }
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session) throw new IdentityRefusal({ status: 401, message: 'Sign in required' });
      const subject = session.user.id;
      if (action === 'devices/approval/reject') {
        const input = (await readBody(request)) as { code: string; proof: IdentityProof };
        return Response.json(await rejectApproval(subject, input.code, input.proof));
      }
      if (action === 'devices/recovery/rotate')
        return Response.json(
          await rotateRecoveryCode(subject, ((await readBody(request)) as { proof: IdentityProof }).proof),
          { headers: { 'cache-control': 'no-store' } },
        );
      if (action === 'devices/approval/request')
        return Response.json(
          await requestApproval(subject, ((await readBody(request)) as { proof: IdentityProof }).proof),
        );
      if (action === 'devices/approval') {
        const input = (await readBody(request)) as {
          code: string;
          approval: FederationEnvelope<'po/device-approval/v1'>;
        };
        return Response.json(await submitApproval(subject, input.code, input.approval));
      }
      if (action === 'hubs/claim')
        return Response.json(
          await claimHub(
            subject,
            ((await readBody(request)) as { claim: FederationEnvelope<'po/hub-claim/v1'> }).claim,
          ),
        );
      if (action === 'devices/recovery/start' || action === 'devices/recovery/code') {
        const input = (await readBody(request)) as { proof: IdentityProof; recoveryCode?: string };
        if (action.endsWith('/code') && typeof input.recoveryCode !== 'string')
          throw new IdentityRefusal({ status: 400, message: 'Recovery code required' });
        return Response.json(
          await recover(subject, input.proof, action.endsWith('/code') ? input.recoveryCode : undefined),
        );
      }
      if (action === 'devices/recovery/admin-approve')
        return Response.json(
          await adminApprove(subject, ((await readBody(request)) as { proof: IdentityProof }).proof),
        );
      if (action === 'personal-org') {
        const input = (await readBody(request)) as { trigger?: unknown };
        if (input.trigger !== undefined) {
          if (input.trigger !== 'cloud-workspace')
            throw new IdentityRefusal({ status: 400, message: 'Unsupported personal organization trigger' });
          const allocation = await ensurePersonalOrg(subject, input.trigger, hint);
          return Response.json({ organizationId: allocation.orgId, ...allocation });
        }
        return Response.json({ organizationId: await personalOrg(subject, hint) });
      }
      if (action === 'organization/delete') {
        const body = (await readBody(request)) as { organizationId?: string };
        if (typeof body.organizationId !== 'string')
          throw new IdentityRefusal({ status: 400, message: 'Organization required' });
        return Response.json(await deleteOrganization(subject, body.organizationId));
      }
      if (action === 'delete-account') return Response.json({ deleted: true, ...(await deleteAccount(subject)) });
      const proof = (await readBody(request)) as IdentityProof;
      if (action === 'devices/revoke') {
        await database.transaction(async (tx) => {
          const device = await trustedDevice(tx, subject, proof.deviceId);
          if (device.organizationId)
            throw new IdentityRefusal({ status: 403, message: 'Unrestricted device required' });
          await admit(tx, subject, 'revoke', proof, device.publicKey);
          if (!proof.targetDeviceId) throw new IdentityRefusal({ status: 400, message: 'Target device required' });
          await tx.run(
            'UPDATE identity_device SET revoked = 1 WHERE id = ? AND subject = ?',
            proof.targetDeviceId,
            subject,
          );
          await tx.run(
            'INSERT INTO identity_revocation (subject, deviceId, createdAt) VALUES (?, ?, ?)',
            subject,
            proof.targetDeviceId,
            now(),
          );
        });
        return Response.json({ revoked: true });
      }
      return Response.json(
        action === 'devices/enroll'
          ? await enroll(subject, proof as DeviceEnrollmentRequest)
          : await mint(subject, proof, action === 'delegated-token'),
      );
    } catch (error) {
      if (error instanceof IdentityRefusal) return Response.json({ error: error.message }, { status: error.status });
      if (error instanceof SyntaxError || error instanceof TypeError)
        return Response.json({ error: 'Invalid device proof' }, { status: 400 });
      throw error;
    }
  }
  ports.startupStage?.('recovery-alarm');
  await scheduleRecovery();
  return {
    database,
    ...roster,
    ...authority,
    memberRosterView: globalTier.memberRosterView,
    readMemberSettings: globalTier.readMemberSettings,
    readMemberProfile: globalTier.readMemberProfile,
    findMemberProfile: globalTier.findMemberProfile,
    fetch: fetchHandler,
    signedIn,
    bootstrap,
    ownerBootstrap,
    personalOrg,
    ensurePersonalOrg,
    allocateWorkspace,
    listOrgWorkspaces,
    isWorkspaceAllocatedToOrg,
    listProvisioningOutbox,
    ackProvisioningOutbox,
    materializeWorkspaceAllocation,
    orgRole,
    isOrgMember,
    ownedTeam,
    hostTeamSource,
    federationAuthority,
    relaySessionFromCookie,
    privateRelayHostEnrollment: relayMembers.hostEnrollment,
    privateRelayLinkedHosts,
    privateRelayLinkedHost,
    drainOutbox,
    overduePurges,
    rotateIssuerKey,
    runDueRecovery,
    async prepareRecovery() {
      await settleDueRecovery();
      await expireBarriers();
    },
    async pruneExpiredEnvelopes() {
      await database.run(
        `DELETE FROM identity_envelope WHERE rowid IN (
           SELECT rowid FROM identity_envelope WHERE expiresAt <= ? ORDER BY expiresAt LIMIT 200
         )`,
        now(),
      );
    },
    close: () => database.close(),
  };
}
