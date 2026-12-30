import { clientMetadata } from '@agimon-ai/po-web-security/browser';
import { expoClient } from '@better-auth/expo/client';
import { createAuthClient } from 'better-auth/client';
import { emailOTPClient } from 'better-auth/client/plugins';

import { identityIssuer, issuerNamespace } from '../accountTrust';
import { clearExpoSession } from '../phoneAccount';
import type { HostedAccountHost, HostedBootstrap, HostedSession, HostedTeam, HostedWorkspace } from './type';

const NATIVE_SESSION = '/api/auth/bootstrap';
/** The app scheme hosted Po Cloud admits as the Origin of a native cookie write. */
const APP_ORIGIN = 'po://';
const TEAM_NAME_MAX = 64;
const DEFAULT_AUTH_BASE = '/api/auth';
const WRONG_CODE = 'That code is wrong or expired. Send a new code to try again.';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string';
const path = (value: unknown): value is string => text(value) && /^\/[A-Za-z0-9/_-]*$/u.test(value);

function teamOf(value: unknown): HostedTeam | undefined {
  if (!isRecord(value) || !text(value.org) || !value.org || !text(value.name) || !text(value.role)) return undefined;
  return { org: value.org, name: value.name, role: value.role };
}

function workspaceOf(value: unknown): HostedWorkspace {
  if (!isRecord(value) || !text(value.id) || !value.id) throw new Error('Po Cloud returned an invalid workspace.');
  return { id: value.id, ...(text(value.name) ? { name: value.name } : {}) };
}

function sessionOf(value: unknown): HostedSession | null {
  if (value === null) return null;
  if (!isRecord(value) || !text(value.userId) || !value.userId || !text(value.email) || !Array.isArray(value.orgs))
    throw new Error('Po Cloud returned an invalid sign-in.');
  const orgs = value.orgs.map(teamOf);
  if (orgs.some((team) => team === undefined)) throw new Error('Po Cloud returned an invalid team.');
  const org = text(value.org) && value.org ? value.org : null;
  // A usable team is one the session acts in and the person still belongs to; anything else asks again.
  const member = org !== null && orgs.some((team) => team?.org === org);
  return {
    userId: value.userId,
    email: value.email,
    name: text(value.name) ? value.name : '',
    org: member ? org : null,
    orgName: member && text(value.orgName) ? value.orgName : null,
    role: member && text(value.role) ? value.role : null,
    needsOrg: member ? null : orgs.length === 0 ? 'create' : 'choose',
    orgs: orgs as HostedTeam[],
  };
}

/** The hosted bootstrap, or undefined when `origin` is not hosted Po Cloud (a self-hosted identity home). */
export function hostedBootstrapOf(origin: string, value: unknown): HostedBootstrap | undefined {
  if (!isRecord(value) || value.kind !== 'hosted') return undefined;
  if (
    value.version !== 1 ||
    !text(value.issuer) ||
    identityIssuer(value.issuer) !== identityIssuer(origin) ||
    !path(value.authBasePath) ||
    !path(value.cloudApiPrefix) ||
    !isRecord(value.methods)
  )
    throw new Error('Po Cloud returned an invalid setup.');
  if (value.workspaces !== undefined && !Array.isArray(value.workspaces))
    throw new Error('Po Cloud returned an invalid workspace list.');
  return {
    kind: 'hosted',
    issuer: identityIssuer(value.issuer),
    authBasePath: value.authBasePath,
    cloudApiPrefix: value.cloudApiPrefix,
    emailOtp: value.methods.emailOtp === true,
    session: sessionOf(value.session),
    workspace: value.workspace == null ? null : workspaceOf(value.workspace),
    ...(value.workspaces === undefined ? {} : { workspaces: value.workspaces.map(workspaceOf) }),
  };
}

/** A slug Better Auth accepts for a new team, unique enough that two people's "Home" never collide. */
export function teamSlug(name: string, random: () => string = () => crypto.randomUUID().slice(0, 8)): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 40) || 'team';
  return `${base}-${random()}`;
}

/**
 * Hosted Po Cloud sign-in on the phone: an email code, then one team for this device. It never calls the
 * self-hosted identity-home routes (`/providers`, `/devices`, `/personal-org`), and keeps its session apart
 * from any self-hosted account on the same phone.
 */
export function createHostedAccount(host: HostedAccountHost) {
  const store = host.secureStore;
  const namespaceOf = async (issuer: string) => `${await issuerNamespace(issuer)}.hosted`;
  const clients = new Map<string, ReturnType<typeof build>>();

  async function build(issuer: string, authBasePath: string) {
    const base = `${issuer}${authBasePath}`;
    return createAuthClient({
      baseURL: base,
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (!target.startsWith(`${base}/`)) throw new Error('Expected a Po Cloud sign-in request.');
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          const metadata = clientMetadata();
          if (metadata) headers.set('x-po-client-metadata', metadata);
          else headers.delete('x-po-client-metadata');
          return host.fetch(input, { ...init, headers, redirect: 'error' });
        },
      },
      plugins: [
        emailOTPClient(),
        expoClient({ scheme: 'po', storagePrefix: await namespaceOf(issuer), storage: store, disableCache: true }),
      ],
    });
  }
  const client = (setup: Pick<HostedBootstrap, 'issuer' | 'authBasePath'>) => {
    const key = `${setup.issuer} ${setup.authBasePath}`;
    let made = clients.get(key);
    if (!made) clients.set(key, (made = build(setup.issuer, setup.authBasePath)));
    return made;
  };

  /** Where each hosted issuer keeps sign-in, learned from its bootstrap. The path is a fixed contract. */
  const setups = new Map<string, Pick<HostedBootstrap, 'issuer' | 'authBasePath'>>();
  const setupOf = (issuer: string) => setups.get(issuer) ?? { issuer, authBasePath: DEFAULT_AUTH_BASE };

  /** The session cookie for this device's hosted account at `issuer`, if signed in. */
  async function cookie(issuer: string): Promise<string | undefined> {
    return (await (await client(setupOf(identityIssuer(issuer)))).getCookie()) || undefined;
  }

  /** Reads the bootstrap. With a session cookie it says who this device is signed in as and in which team. */
  async function readBootstrap(origin: string): Promise<HostedBootstrap | undefined> {
    const issuer = identityIssuer(origin);
    const signedIn = await cookie(issuer);
    const response = await host.fetch(`${issuer}${NATIVE_SESSION}`, {
      method: 'GET',
      headers: signedIn ? { cookie: signedIn } : {},
      redirect: 'error',
    });
    if (response.status === 404 || !response.headers.get('content-type')?.includes('json')) return undefined;
    if (!response.ok) throw new Error(`Po Cloud answered ${response.status}. Try again in a moment.`);
    const bootstrap = hostedBootstrapOf(issuer, await response.json());
    if (bootstrap) setups.set(issuer, { issuer, authBasePath: bootstrap.authBasePath });
    return bootstrap;
  }

  // One cookie per issuer. A pointer lets sign-out and a different subject retire the old record.
  const options = { keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  async function stageSlot(issuer: string) {
    const pointer = (await namespaceOf(issuer)) + '.team';
    const key = await store.getItemAsync(pointer, options);
    const clear = async () => {
      if (key?.startsWith(pointer + '.')) await store.deleteItemAsync(key, options);
      if (key) await store.deleteItemAsync(pointer, options);
    };
    return { pointer, key, clear };
  }

  async function discover(origin: string): Promise<HostedBootstrap | undefined> {
    const next = await readBootstrap(origin);
    if (!next) return;
    const slot = await stageSlot(next.issuer);
    if (!slot.key) return next;
    const raw = slot.key.startsWith(slot.pointer + '.') && (await store.getItemAsync(slot.key, options));
    let stage: unknown;
    try {
      stage = raw && JSON.parse(raw);
    } catch {
      stage = null;
    }
    const session = next.session;
    if (
      !session ||
      !isRecord(stage) ||
      stage.version !== 1 ||
      stage.issuer !== next.issuer ||
      stage.subject !== session.userId
    ) {
      await slot.clear();
      return next;
    }
    if (text(stage.orgId) && stage.orgId) return { ...next, pendingOrgId: stage.orgId };
    // The response was lost. Even an automatically active organization needs explicit confirmation.
    if (!session.orgs.length) await slot.clear();
    return {
      ...next,
      session: {
        ...session,
        org: null,
        orgName: null,
        role: null,
        needsOrg: session.orgs.length ? 'choose' : 'create',
      },
    };
  }

  async function post(setup: HostedBootstrap, route: string, body: object): Promise<unknown> {
    const auth = await client(setup);
    const result = await auth.$fetch<unknown>(route, {
      method: 'POST',
      body,
      headers: { origin: APP_ORIGIN },
    });
    if (result.error) throw new Error('Po Cloud could not finish this request. Try again.');
    return result.data;
  }

  async function reread(setup: HostedBootstrap): Promise<HostedBootstrap> {
    const next = await readBootstrap(setup.issuer);
    if (!next) throw new Error('Po Cloud is no longer reachable here.');
    return next;
  }

  function checkOtpError(
    error: { status?: number; code?: unknown } | null,
    fallback: string,
    retryAfter?: number,
  ): void {
    if (!error) return;
    if (error.status === 429)
      throw Object.assign(new Error('Too many attempts. Try again later.'), {
        status: 429,
        retryAfter,
        inboxLimited: error.code === 'EMAIL_SEND_LIMITED',
      });
    if (error.status && error.status >= 500) throw new Error('Po Cloud is temporarily unavailable.');
    throw new Error(fallback);
  }
  /** Consumes the code once. Retry only discover() if the subsequent session read fails. */
  async function signInWithCode(setup: HostedBootstrap, email: string, otp: string): Promise<void> {
    const result = await (await client(setup)).signIn.emailOtp({ email, otp });
    checkOtpError(result.error, WRONG_CODE);
  }

  async function createOrganization(setup: HostedBootstrap, name: string): Promise<string> {
    const orgName = name.trim();
    if (!orgName || orgName.length > TEAM_NAME_MAX) throw new Error('Name your team in 1 to 64 characters.');
    const { issuer, session } = setup;
    if (!session || session.orgs.length) throw new Error('Sign in and check your teams first.');
    const slot = await stageSlot(issuer);
    if (slot.key) throw new Error('Check your teams before creating another team.');
    const subject = session.userId;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(subject));
    const key =
      slot.pointer + '.' + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    const stage = { version: 1, issuer, subject, orgName, createdAt: Date.now() };
    await store.setItemAsync(slot.pointer, key, options);
    await store.setItemAsync(key, JSON.stringify(stage), options);
    const created = await post(setup, '/organization/create', { name: orgName, slug: teamSlug(orgName) });
    if (!isRecord(created) || !text(created.id) || !created.id) throw new Error('Po Cloud returned an invalid team.');
    await store.setItemAsync(key, JSON.stringify({ ...stage, orgId: created.id }), options);
    return created.id;
  }

  async function activateTeam(setup: HostedBootstrap, org: string): Promise<HostedBootstrap> {
    const slot = await stageSlot(setup.issuer);
    const switching = !!setup.session?.org && setup.session.org !== org;
    const current = !switching && setup.session?.orgs.some((team) => team.org === org) ? setup : await reread(setup);
    if (
      !current.session ||
      current.session.userId !== setup.session?.userId ||
      (switching && current.session.org !== setup.session?.org) ||
      !current.session.orgs.some((team) => team.org === org)
    ) {
      if (current.session?.userId !== setup.session?.userId) await slot.clear();
      throw new Error('You are no longer in that team. Choose another.');
    }
    await post(current, '/organization/set-active', { organizationId: org });
    if (switching) host.purgeSnapshots();
    const next = await reread(current);
    if (next.session?.userId !== current.session.userId) {
      await slot.clear();
      throw new Error('Sign in again to check your teams.');
    }
    if (next.session.org !== org) throw new Error('Po Cloud did not switch to that team. Try again.');
    await slot.clear();
    return next;
  }

  return {
    discover,
    cookie,
    async sendCode(setup: HostedBootstrap, email: string): Promise<void> {
      if (!setup.emailOtp) throw new Error('Email codes are off on this Po Cloud.');
      // Only the IP limiter includes a retry header. Inbox errors have localized bodies.
      let retryAfter: number | undefined;
      const result = await (
        await client(setup)
      ).emailOtp.sendVerificationOtp(
        { email, type: 'sign-in' },
        {
          onError({ response }) {
            const seconds = Number(response.headers.get('x-retry-after') || response.headers.get('retry-after'));
            if (Number.isFinite(seconds) && seconds > 0) retryAfter = Math.ceil(seconds);
          },
        },
      );
      checkOtpError(result.error, 'Could not send the email code.', retryAfter);
    },
    signInWithCode,
    async verifyCode(setup: HostedBootstrap, email: string, otp: string): Promise<HostedBootstrap> {
      await signInWithCode(setup, email, otp);
      return reread(setup);
    },
    createOrganization,
    activateTeam,
    chooseTeam: activateTeam,
    async createTeam(setup: HostedBootstrap, name: string): Promise<HostedBootstrap> {
      return activateTeam(setup, await createOrganization(setup, name));
    },
    /** Signs this device out of hosted Po Cloud. The local session goes even when the server cannot be reached. */
    async signOut(setup: Pick<HostedBootstrap, 'issuer' | 'authBasePath'>): Promise<void> {
      host.purgeSnapshots();
      await (await client(setup)).signOut().catch(() => undefined);
      await clearExpoSession(store, await namespaceOf(setup.issuer));
      await (await stageSlot(setup.issuer)).clear();
    },
  };
}

export type HostedAccount = ReturnType<typeof createHostedAccount>;
