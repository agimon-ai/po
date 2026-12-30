// Sign-in pieces Po Cloud needed first: mailed links and codes with their copy, a per-address send limit, and Po
// Desktop's device sign-in into a chosen team. Every host gets them from the one engine.
import type { SqliteDatabase } from '@agimon-ai/po-persist/sqlite';
import type { BetterAuthPlugin, GenericEndpointContext } from 'better-auth';
import type { DBAdapter } from 'better-auth/adapters';
import {
  APIError,
  createAuthEndpoint,
  createAuthMiddleware,
  freshSessionMiddleware,
  sessionMiddleware,
} from 'better-auth/api';
import { setSessionCookie } from 'better-auth/cookies';
import { twoFactor } from 'better-auth/plugins';

import { authLanguage } from '../authLocale';
import type { AuthLanguageSource, AuthTranslate } from '../authLocale/type';
import type { IdentityEmailSender } from '../emailSender';

/** Better Auth only challenges credential sign-ins by default. Extend its matcher,
 * not its code verification, challenge cookies, attempt limits or session disposal.
 * Device redemption already requires approval by a signed-in account. */
export function accountTwoFactor() {
  const plugin = twoFactor({
    issuer: 'Po',
    allowPasswordless: true,
    backupCodeOptions: { storeBackupCodes: 'encrypted' },
  });
  const primary = new Set([
    '/magic-link/verify',
    '/verify-email',
    '/email-otp/verify-email',
    '/passkey/verify-authentication',
    '/passkey/verify-registration',
  ]);
  for (const hook of plugin.hooks.after) {
    const credential = hook.matcher.bind(hook);
    hook.matcher = (ctx) =>
      credential(ctx) || primary.has(ctx.path ?? '') || /^\/(sign-in|callback|sso)\//u.test(ctx.path ?? '');
  }
  return plugin;
}

/** Run after the two-factor plugin, before any plugin that forwards a redirect. */
export function accountChallenge(issuer: string): BetterAuthPlugin {
  const management = new Set(['/two-factor/enable', '/two-factor/disable', '/two-factor/generate-backup-codes']);
  return {
    id: 'po-account-challenge',
    hooks: {
      before: [
        {
          matcher: (ctx) => management.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            await freshSessionMiddleware(ctx);
          }),
        },
      ],
      after: [
        {
          matcher: (ctx) =>
            (ctx.context.returned as { twoFactorRedirect?: boolean } | null)?.twoFactorRedirect === true,
          handler: createAuthMiddleware(async (ctx) => {
            // Magic links and provider callbacks retain their original redirect status.
            const headers = ctx.context.responseHeaders;
            const location = headers?.get('location');
            if (!location || !headers) return;
            const target = new URL(location, issuer);
            const next = target.origin === new URL(issuer).origin ? target.pathname + target.search : '/';
            headers.set('location', '/api/auth/browser/two-factor?next=' + encodeURIComponent(next));
            headers.set('cache-control', 'no-store');
          }),
        },
        {
          matcher: (ctx) => ctx.path === '/two-factor/verify-totp',
          handler: createAuthMiddleware(async (ctx) => {
            // Only setup rotates an existing session. A sign-in has no prior session.
            const current = ctx.context.newSession;
            if (!current || !ctx.context.session || !current.user.twoFactorEnabled) return;
            const store = ctx.context.internalAdapter;
            const sessions = await store.listSessions(current.user.id);
            const other = sessions.filter((s) => s.token !== current.session.token).map((s) => s.token);
            if (other.length) await store.deleteSessions(other);
          }),
        },
      ],
    },
  };
}
export type AuthEmailKind = 'verify-email' | 'magic-link' | 'reset-password' | 'invitation';
export type AuthCodeType = 'sign-in' | 'email-verification' | 'forget-password' | 'change-email';

function linkCopy(t: AuthTranslate, kind: AuthEmailKind, url: string, invitedBy?: string, organization?: string) {
  switch (kind) {
    case 'verify-email':
      return {
        subject: t('auth.email.verify.subject', 'Confirm your Po email'),
        text: t(
          'auth.email.verify.body',
          'Confirm your email address to finish setting up Po:\n\n{url}\n\nIf you did not sign up, ignore this email.',
          { url },
        ),
      };
    case 'magic-link':
      return {
        subject: t('auth.email.magicLink.subject', 'Your Po sign-in link'),
        text: t(
          'auth.email.magicLink.body',
          'Use this link to sign in to Po. It expires in 5 minutes.\n\n{url}\n\nIf you did not ask to sign in, ignore this email.',
          { url },
        ),
      };
    case 'reset-password':
      return {
        subject: t('auth.email.reset.subject', 'Reset your Po password'),
        text: t(
          'auth.email.reset.body',
          'Use this link to choose a new Po password:\n\n{url}\n\nIf you did not ask for this, ignore this email.',
          { url },
        ),
      };
    case 'invitation': {
      const team = organization ?? t('auth.email.invitation.team', 'a team');
      const sender = invitedBy ?? t('auth.email.invitation.sender', 'Someone');
      return {
        subject: t('auth.email.invitation.subject', 'Join {organization} on Po', { organization: team }),
        text: t(
          'auth.email.invitation.body',
          '{invitedBy} invited you to join {organization} on Po. The invitation expires in 7 days.\n\n{url}\n\nIf you were not expecting this, ignore this email.',
          { url, invitedBy: sender, organization: team },
        ),
      };
    }
  }
}

function codeCopy(t: AuthTranslate, type: AuthCodeType, otp: string) {
  switch (type) {
    case 'sign-in':
      return {
        subject: t('auth.email.signIn.subject', 'Your Po sign-in code'),
        text: t(
          'auth.email.signIn.body',
          'Your Po sign-in code is {otp}. It expires in 5 minutes.\n\nIf you did not ask to sign in, ignore this email.',
          { otp },
        ),
      };
    case 'email-verification':
      return {
        subject: t('auth.email.verifyCode.subject', 'Confirm your Po email'),
        text: t(
          'auth.email.verifyCode.body',
          'Your Po email confirmation code is {otp}. It expires in 5 minutes.\n\nIf you did not sign up, ignore this email.',
          { otp },
        ),
      };
    case 'forget-password':
      return {
        subject: t('auth.email.resetCode.subject', 'Reset your Po password'),
        text: t(
          'auth.email.resetCode.body',
          'Your Po password reset code is {otp}. It expires in 5 minutes.\n\nIf you did not ask for this, ignore this email.',
          { otp },
        ),
      };
    case 'change-email':
      return {
        subject: t('auth.email.changeEmail.subject', 'Confirm your new Po email'),
        text: t(
          'auth.email.changeEmail.body',
          'Your Po email change code is {otp}. It expires in 5 minutes.\n\nIf you did not ask for this, ignore this email.',
          { otp },
        ),
      };
  }
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Mails better-auth's links and codes. Keys hash the link token or the code, so neither reaches the provider's logs.
 * A failed send refuses the request plainly: the sender's own error may name the recipient, so it is not passed on.
 */
export function authMail(email: IdentityEmailSender, source?: AuthLanguageSource) {
  const deliver = async (message: Parameters<IdentityEmailSender['send']>[0], t: AuthTranslate) => {
    try {
      await email.send(message);
    } catch (error) {
      // Report only a known failure category, never provider text or recipient details.
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw APIError.fromStatus('SERVICE_UNAVAILABLE', {
        code: timedOut ? 'EMAIL_DELIVERY_TIMEOUT' : 'EMAIL_DELIVERY_FAILED',
        message: t('auth.email.sendFailed', 'The email could not be sent. Try again in a moment.'),
      });
    }
  };
  return {
    async link(
      kind: AuthEmailKind,
      to: string,
      url: string,
      token: string,
      invitedBy?: string,
      organization?: string,
      headers?: Headers,
    ) {
      const { t } = authLanguage(headers, source);
      await deliver(
        {
          to,
          ...linkCopy(t, kind, url, invitedBy, organization),
          key: `v2:po-auth:${kind}:${await sha256Hex(token)}`,
        },
        t,
      );
    },
    async code(to: string, otp: string, type: AuthCodeType, headers?: Headers) {
      const { t } = authLanguage(headers, source);
      await deliver(
        {
          to,
          ...codeCopy(t, type, otp),
          key: `v2:po-auth:email-otp:${type}:${await sha256Hex(`${to.toLowerCase()}\n${type}\n${otp}`)}`,
        },
        t,
      );
    },
  };
}

/** Mail sent to one address per window, on top of the per-client limits, so nobody can flood an inbox. */
const SEND_LIMIT = { max: 3, windowMs: 10 * 60 * 1000 };

/**
 * One transaction counts and records each send, so concurrent requests for one address cannot both slip through.
 * `database` is read per request: the engine opens it after building the options this plugin belongs to.
 */
export function emailSendLimit(
  database: () => SqliteDatabase,
  now: () => number,
  source?: AuthLanguageSource,
): BetterAuthPlugin {
  const mailPaths = new Set(['/email-otp/send-verification-otp', '/sign-in/magic-link', '/request-password-reset']);
  return {
    id: 'po-email-send-limit',
    hooks: {
      before: [
        {
          matcher: (ctx) => mailPaths.has(ctx.path ?? ''),
          handler: createAuthMiddleware(async (ctx) => {
            const address = (ctx.body as { email?: unknown } | undefined)?.email;
            if (typeof address !== 'string') return;
            const email = address.trim().toLowerCase();
            const time = now();
            const allowed = await database().transaction(async (tx) => {
              await tx.run('DELETE FROM identity_email_send WHERE sentAt <= ?', time - SEND_LIMIT.windowMs);
              const sent = await tx.get<{ n: number }>(
                'SELECT COUNT(*) AS n FROM identity_email_send WHERE email = ?',
                email,
              );
              if ((sent?.n ?? 0) >= SEND_LIMIT.max) return false;
              await tx.run('INSERT INTO identity_email_send (email, sentAt) VALUES (?, ?)', email, time);
              return true;
            });
            if (!allowed)
              throw APIError.from('TOO_MANY_REQUESTS', {
                code: 'EMAIL_SEND_LIMITED',
                message: authLanguage(ctx.headers, source).t(
                  'auth.email.sendLimited',
                  'Too many emails requested. Try again later.',
                ),
              });
            // Better Auth would otherwise send in the background and report success before delivery fails.
            ctx.context.runInBackgroundOrAwait = async (work) => {
              await work;
            };
          }),
        },
      ],
    },
  };
}

const DEVICE_TEAM_PATH = '/device/organization';
const DEVICE_TEAM_PREFIX = 'po-device-team:';
const USER_CODE = /^[A-Za-z0-9-]{1,16}$/;
const TEAM_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface DeviceCodeRow {
  deviceCode: string;
  userCode: string;
  userId?: string | null;
  status: string;
  expiresAt: Date | string;
}

/**
 * Po Desktop's sign-in. The page that allows a device code may first record the team the new session acts in; the
 * token applies it after checking membership again, and also sets the session cookie Desktop carries, as after an
 * email-code sign-in. Desktop's session never takes the browser's own active team.
 */
export function deviceTeamChoice(source?: AuthLanguageSource): BetterAuthPlugin {
  return {
    id: 'po-device-team',
    endpoints: {
      deviceTeam: createAuthEndpoint(DEVICE_TEAM_PATH, { method: 'POST', use: [sessionMiddleware] }, async (ctx) => {
        const { t } = authLanguage(ctx.headers, source);
        const { userCode, organizationId } = (ctx.body ?? {}) as Record<string, unknown>;
        if (
          typeof userCode !== 'string' ||
          typeof organizationId !== 'string' ||
          !USER_CODE.test(userCode) ||
          !TEAM_ID.test(organizationId)
        )
          throw APIError.fromStatus('BAD_REQUEST', {
            message: t('auth.device.codeAndTeamRequired', 'A sign-in code and a team are required.'),
          });
        const userId = ctx.context.session.user.id;
        const candidates = [...new Set([userCode, userCode.replace(/-/g, '').toUpperCase()])];
        const code = await ctx.context.adapter.findOne<DeviceCodeRow>({
          model: 'deviceCode',
          where: [{ field: 'userCode', operator: 'in', value: candidates }],
        });
        if (
          !code ||
          code.status !== 'pending' ||
          new Date(code.expiresAt).getTime() <= Date.now() ||
          (code.userId && code.userId !== userId)
        )
          throw APIError.fromStatus('BAD_REQUEST', {
            message: t('auth.device.codeNotPending', 'This sign-in code is no longer waiting.'),
          });
        if (!(await isMember(ctx.context.adapter, userId, organizationId)))
          throw APIError.fromStatus('FORBIDDEN', {
            message: t('auth.team.notMember', 'You are not a member of that team.'),
          });
        const identifier = `${DEVICE_TEAM_PREFIX}${code.deviceCode}`;
        await ctx.context.internalAdapter.deleteVerificationByIdentifier(identifier);
        await ctx.context.internalAdapter.createVerificationValue({
          identifier,
          value: JSON.stringify({ org: organizationId, userId }),
          expiresAt: new Date(code.expiresAt),
        });
        return ctx.json({ ok: true });
      }),
    },
    hooks: {
      after: [
        {
          matcher: (ctx) => ctx.path === '/device/token',
          handler: createAuthMiddleware(async (ctx) => {
            const granted = ctx.context.newSession;
            if (!granted) return;
            const deviceCode = (ctx.body as { device_code?: unknown } | undefined)?.device_code;
            if (typeof deviceCode === 'string') {
              const org = await deviceTeam(ctx.context, deviceCode, granted.user.id);
              if (org !== undefined) {
                await ctx.context.internalAdapter.updateSession(granted.session.token, { activeOrganizationId: org });
                (granted.session as { activeOrganizationId?: string }).activeOrganizationId = org;
              }
            }
            await setSessionCookie(ctx, granted);
          }),
        },
      ],
    },
  };
}

/**
 * The team an approved device code acts in, read once: the one chosen on the approval page while the person still
 * belongs to it, else their only team. Undefined when neither holds.
 */
export async function deviceTeam(
  context: Pick<GenericEndpointContext['context'], 'adapter' | 'internalAdapter'>,
  deviceCode: string,
  userId: string,
): Promise<string | undefined> {
  const identifier = `${DEVICE_TEAM_PREFIX}${deviceCode}`;
  const row = await context.internalAdapter.findVerificationValue(identifier);
  await context.internalAdapter.deleteVerificationByIdentifier(identifier);
  let chosen: { org?: unknown; userId?: unknown };
  try {
    chosen = row ? (JSON.parse(row.value) ?? {}) : {};
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    // Treat a corrupt choice as absent and resolve membership below.
    chosen = {};
  }
  if (
    typeof chosen.org === 'string' &&
    chosen.userId === userId &&
    (await isMember(context.adapter, userId, chosen.org))
  )
    return chosen.org;
  // The device page asks only a person with several teams, so one team is the answer.
  const teams = await context.adapter.findMany<{ organizationId: string }>({
    model: 'member',
    where: [{ field: 'userId', value: userId }],
    limit: 2,
  });
  return teams.length === 1 ? teams[0]?.organizationId : undefined;
}

async function isMember(adapter: DBAdapter, userId: string, org: string): Promise<boolean> {
  return !!(await adapter.findOne({
    model: 'member',
    where: [
      { field: 'userId', value: userId },
      { field: 'organizationId', value: org },
    ],
  }));
}
