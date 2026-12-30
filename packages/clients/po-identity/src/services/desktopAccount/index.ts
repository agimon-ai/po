import { AUTH_PAIRING_PROOF_PATH } from '@agimon-ai/po-core';
import { DEFAULT_CLOUD_ORIGIN } from '@agimon-ai/po-core/cloudOrigin';
import {
  archiveIntegrity,
  exactPackageVersion,
  npmPackageName,
  readBoundedBody,
  sha512Integrity,
} from '@agimon-ai/po-core/verifiedArchive';
import { Duration, Effect, Option, Result, Schema } from 'effect';

import {
  CloudEnrollmentUnavailable,
  OrgPluginLibraryError,
  SignInCancelled,
} from '../../dataTypes/desktopAccountErrors';
import { isTeamCall, teamRequestOver } from '../teamClient';
import type { TeamCall } from '../teamClient/type';
import type {
  CloudAccount,
  CloudAccountOptions,
  CloudAccountRecord,
  CloudAccountRunEffect,
  CloudAccountStatus,
  CloudAccountStore,
  CloudSignInResult,
  CloudSignInStart,
  CloudSignInTarget,
  OrgPluginPin,
  OrgPluginRelease,
} from './type';

/** The hosted Po Cloud identity home used when nothing else is configured. */
export const DEFAULT_CLOUD_ISSUER = DEFAULT_CLOUD_ORIGIN;
/** Environment variable naming the Po Cloud identity home. */
export const CLOUD_ISSUER_ENV = 'PO_DESKTOP_CLOUD_ISSUER';
/** The app origin the identity home trusts; Node fetch sends sec-fetch-* headers, so Better Auth requires one. */
const APP_ORIGIN = 'po://';
const CLOUD_HOST_KEY = 'cloud';
const CLOUD_LABEL = 'Po Cloud';
/** Better Auth's mount on the hosted identity home. */
const AUTH_BASE = '/api/auth';
/** The hosted gateway's native bootstrap: the signed-in person, their org and workspace. */
const NATIVE_SESSION = '/api/auth/bootstrap';
/** The only device client po-cloud-auth accepts. */
const DESKTOP_CLIENT_ID = 'po-desktop';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** RFC 8628 says to wait 5 more seconds after every slow_down. */
const SLOW_DOWN_SECONDS = 5;
const PERSONAL_PLUGINS = '/hosts/cloud/api/plugins/library/personal/releases';
const ORG_PLUGINS = '/hosts/cloud/api/plugins/library/releases';
const ORG_PLUGIN_MAX_ARCHIVE = 32 * 1024 * 1024;
const ORG_PLUGIN_HASH = /^[a-f0-9]{64}$/u;

function isOrgPluginPin(value: unknown, org: string): value is OrgPluginPin {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { org: owner, name, version, sha256, integrity, size } = value as Record<string, unknown>;
  return (
    owner === org &&
    typeof name === 'string' &&
    name.length <= 214 &&
    npmPackageName.test(name) &&
    typeof version === 'string' &&
    version.length <= 128 &&
    exactPackageVersion.test(version) &&
    typeof sha256 === 'string' &&
    ORG_PLUGIN_HASH.test(sha256) &&
    typeof integrity === 'string' &&
    sha512Integrity.test(integrity) &&
    typeof size === 'number' &&
    Number.isSafeInteger(size) &&
    size > 0 &&
    size <= ORG_PLUGIN_MAX_ARCHIVE
  );
}

function isOrgPluginRelease(value: unknown, org: string): value is OrgPluginRelease {
  if (!isOrgPluginPin(value, org)) return false;
  const { kind, uploader, removed, enabled, cloud, compiledWasm } = value as Partial<OrgPluginRelease>;
  return (
    (kind === 'agent' || kind === 'runtime') &&
    typeof uploader === 'string' &&
    uploader.length > 0 &&
    typeof removed === 'boolean' &&
    typeof enabled === 'boolean' &&
    (compiledWasm === undefined ||
      (kind === 'runtime' &&
        Array.isArray(compiledWasm) &&
        compiledWasm.length <= 32 &&
        compiledWasm.every((file) => typeof file === 'string' && file.length <= 256 && file.endsWith('.wasm')))) &&
    (cloud?.status === 'ready' ||
      ((cloud?.status === 'desktop-only' ||
        (kind === 'agent' && cloud?.status === 'agent-resources') ||
        (kind === 'runtime' && (cloud?.status === 'runtime-ready' || cloud?.status === 'runtime-staging'))) &&
        typeof cloud.reason === 'string'))
  );
}

async function pluginPayload(response: Response) {
  const bytes = await readBoundedBody(response.body, 1024 * 1024);
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as {
    releases?: unknown;
    release?: unknown;
  } | null;
}
function pluginRelease(value: unknown, org: string, personalOwner?: string): OrgPluginRelease {
  if (!isOrgPluginRelease(value, org) || value.personalOwner !== personalOwner)
    throw new Error('Po returned an invalid organization plugin library.');
  const { name, version, sha256, integrity, size, kind, uploader, removed, enabled, cloud, compiledWasm } = value;
  return {
    org,
    ...(personalOwner !== undefined ? { personalOwner } : {}),
    name,
    version,
    sha256,
    integrity,
    size,
    kind,
    uploader,
    removed,
    enabled,
    ...(compiledWasm ? { compiledWasm: [...compiledWasm] } : {}),
    cloud: cloud.status === 'ready' ? { status: 'ready' } : { status: cloud.status, reason: cloud.reason },
  };
}

/**
 * The Po Cloud issuer origin. Packaged builds refuse the development default so a shipped app never
 * signs in somewhere its build did not name.
 */
export function resolveCloudIssuer(configured: string | undefined, packaged: boolean): string {
  const raw = configured?.trim();
  if (raw === undefined || raw === '') {
    if (packaged) throw new Error(`Po Cloud is not configured for this build. Set ${CLOUD_ISSUER_ENV}.`);
    return DEFAULT_CLOUD_ISSUER;
  }
  const url = new URL(raw);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  )
    throw new Error(`${CLOUD_ISSUER_ENV} must be an HTTPS origin.`);
  return url.origin;
}

interface PendingSignIn extends CloudSignInStart {
  deviceCode: string;
  intervalMs: number;
  expiresAt: number;
  abort: AbortController;
}

const SIGN_IN_CANCELLED = 'Sign-in was cancelled.';
const SIGN_IN_REPLACED = 'That sign-in was replaced.';

function waitEffect(ms: number, signal: AbortSignal): Effect.Effect<void, SignInCancelled> {
  return Effect.suspend(() =>
    signal.aborted
      ? Effect.fail(new SignInCancelled({ message: SIGN_IN_CANCELLED }))
      : Effect.sleep(Duration.millis(ms)),
  );
}

function wait(ms: number, signal: AbortSignal, runEffect: CloudAccountRunEffect): Promise<void> {
  return runEffect(waitEffect(ms, signal), { signal }).catch((error: unknown) => {
    if (signal.aborted) throw new Error(SIGN_IN_CANCELLED);
    throw error;
  });
}

function readRecord(value: string | undefined): IdentifiedRecord | undefined {
  if (value === undefined) return undefined;
  // Invalid stored credentials are unusable. Never expose their contents in diagnostics.
  const decoded = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown))(value);
  if (Result.isFailure(decoded)) return undefined;
  const parsed = decoded.success;
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  const { recordId, subject, cookie, org, issuer, email, team, cloud } = parsed as Record<string, unknown>;
  return typeof recordId === 'string' &&
    recordId.length > 0 &&
    nonempty(subject) &&
    typeof cookie === 'string' &&
    typeof org === 'string' &&
    typeof issuer === 'string' &&
    typeof email === 'string'
    ? {
        recordId,
        cookie,
        org,
        subject,
        issuer,
        email,
        ...(typeof team === 'string' && team ? { team } : {}),
        ...(cloud === false ? { cloud } : {}),
      }
    : undefined;
}

/** The Better Auth session cookie pair(s) from a sign-in response, ready to send as a Cookie header. */
function sessionCookie(headers: Headers): string {
  const pairs = headers.getSetCookie().flatMap((cookie) => {
    const [pair = '', ...attributes] = cookie.split(';');
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (separator <= 0 || value === '' || !name.endsWith('session_token')) return [];
    if (attributes.some((attribute) => /^\s*max-age\s*=\s*0\s*$/iu.test(attribute))) return [];
    return [`${name}=${value}`];
  });
  if (pairs.length === 0) throw new Error('Po Cloud did not return a session. Try again.');
  return pairs.join('; ');
}

async function failure(response: Response, fallback: string): Promise<Error> {
  const body = (await response.json().catch(() => undefined)) as { message?: unknown; error?: unknown } | undefined;
  const message = typeof body?.message === 'string' ? body.message : typeof body?.error === 'string' ? body.error : '';
  return new Error(message || `${fallback} (${String(response.status)})`);
}

/** A Team page call from the renderer, which is untrusted: only the Team routes, with a plain JSON body. */
function teamCallOf(value: unknown): TeamCall {
  if (typeof value !== 'object' || value === null) throw new Error('Po Cloud refused this Team request.');
  const { method, path, body } = value as Record<string, unknown>;
  const call = { method, path, ...(body === undefined ? {} : { body }) } as TeamCall;
  if (
    typeof path !== 'string' ||
    !isTeamCall(call) ||
    (body !== undefined && (typeof body !== 'object' || body === null))
  )
    throw new Error('Po Cloud refused this Team request.');
  return call;
}
type IdentifiedRecord = CloudAccountRecord & CloudSignInTarget & { subject: string };

const mutations = new WeakMap<CloudAccountStore, Promise<unknown>>();
const BOOTSTRAP_TIMEOUT_MS = 5_000;

const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
type Session = NonNullable<CloudAccountStatus['recovery']> & {
  userId: string;
  org: string | null;
  cloud: boolean;
  team?: string;
};
function sessionOf(value: unknown): Session | null | undefined {
  const body = value as { session?: Record<string, unknown> | null; cloud?: unknown } | null;
  if (body?.session === null) return null;
  if (!body?.session || (body.cloud !== undefined && typeof body.cloud !== 'boolean')) return undefined;
  const { userId, email, org, orgs, needsOrg, orgName } = body.session;
  if (
    !nonempty(userId) ||
    !nonempty(email) ||
    !Array.isArray(orgs) ||
    (org !== null && !nonempty(org)) ||
    (needsOrg != null && needsOrg !== 'choose' && needsOrg !== 'create')
  )
    return undefined;
  const teams: { org: string; name: string }[] = [];
  for (const item of orgs) {
    if (!nonempty(item?.org) || typeof item.name !== 'string') return undefined;
    teams.push({ org: item.org, name: item.name });
  }
  const active = !needsOrg && teams.some((t) => t.org === org) ? org : null;
  return {
    userId,
    email,
    org: active,
    orgs: teams,
    cloud: body.cloud !== false,
    ...(nonempty(orgName) ? { team: orgName } : {}),
  };
}

/** "Sign in with Po" (device authorization) from the main process, with the session held for the presentation proxy. */
export function createCloudAccount(options: CloudAccountOptions): CloudAccount {
  const request = options.fetch ?? fetch;
  const runEffect: CloudAccountRunEffect = options.runEffect;
  const metadataHeaders = (): Record<string, string> => {
    const value = options.clientMetadata?.();
    return value ? { 'x-po-client-metadata': value } : {};
  };

  const identity = (
    issuer: string,
    route: string,
    init: { body?: unknown; cookie?: string; signal?: AbortSignal } = {},
  ): Promise<Response> =>
    request(new URL(route, issuer), {
      method: init.body === undefined ? 'GET' : 'POST',
      headers: {
        ...(init.body === undefined ? {} : { 'content-type': 'application/json', 'x-po-csrf': '1' }),
        origin: APP_ORIGIN,
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...metadataHeaders(),
      },
      redirect: 'error',
      signal: init.signal,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

  const proxy = async (method: string, route: string, body?: unknown): Promise<Response> => {
    const configured = options.proxy;
    if (!configured) throw new Error('This host has no Po Cloud proxy.');
    return request(new URL(`/api/hosts${route}`, configured.url), {
      method,
      redirect: 'error',
      headers: {
        ...metadataHeaders(),
        origin: new URL(configured.url).origin,
        'x-po-cloud-key': configured.cloudKey,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };

  /** Removes the cloud host, which also drops its credential and closes its sockets. */
  const detach = async (): Promise<void> => {
    if (!options.proxy || options.proxy.ready?.() === false) return;
    const removed = await proxy('DELETE', `/${CLOUD_HOST_KEY}`);
    await removed.body?.cancel();
    if (!removed.ok && removed.status !== 404) throw await failure(removed, 'Po Cloud could not be disconnected');
  };

  const attach = async (record: CloudAccountRecord): Promise<void> => {
    if (!options.proxy) return;
    await detach();
    // Account sign-in never connects a computer. A Node issuer needs the existing pairing flow instead.
    if (record.cloud === false) return;
    const added = await proxy('POST', '', { hostKey: CLOUD_HOST_KEY, origin: record.issuer, label: CLOUD_LABEL });
    if (!added.ok) throw await failure(added, 'Po Cloud could not be connected');
    await added.body?.cancel();
    const stored = await proxy('PUT', `/${CLOUD_HOST_KEY}/credential`, { cookie: record.cookie, org: record.org });
    if (!stored.ok) throw await failure(stored, 'Po Cloud could not be connected');
    await stored.body?.cancel();
  };

  type RecoveryReason = 'access_revoked' | 'identity_changed';
  let pendingRecovery: { record: IdentifiedRecord; session: Session; reason: RecoveryReason } | undefined;
  let expired = false;
  const statusOf = (
    record?: CloudAccountRecord,
    verification: CloudAccountStatus['verification'] = 'live',
  ): CloudAccountStatus => {
    if (!record) {
      const recovery = pendingRecovery;
      return {
        signedIn: false,
        verified: true,
        offline: false,
        verification: recovery?.reason ?? (expired ? 'session_expired' : 'signed_out'),
        ...(recovery
          ? { recovery: { email: recovery.session.email, orgs: structuredClone(recovery.session.orgs) } }
          : {}),
      };
    }
    return {
      verification,
      signedIn: true,
      verified: verification === 'live',
      offline: verification === 'offline',
      issuer: record.issuer,
      ...(verification === 'live' ? { subject: record.subject } : {}),
      email: record.email,
      org: record.org,
      ...(record.team ? { team: record.team } : {}),
      ...(record.cloud === false ? { cloud: false } : {}),
    };
  };

  const { store } = options;
  let boundId: string | undefined;
  let sequence = 0;
  let offlineId: string | undefined;
  let catalog: { id: string; value: Awaited<ReturnType<CloudAccount['listOrgPlugins']>> } | undefined;
  const mutate = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = (mutations.get(store) ?? Promise.resolve()).then(operation);
    mutations.set(
      store,
      result.then(
        () => undefined,
        () => undefined,
      ),
    );
    return result;
  };

  const load = async (): Promise<IdentifiedRecord | undefined> => readRecord(await store.load());

  const matches = (disk: IdentifiedRecord | undefined, expected: CloudSignInTarget): boolean =>
    disk !== undefined && disk.recordId === expected.recordId;

  const clearIfMatches = async (expected: CloudSignInTarget): Promise<boolean> => {
    if (store.clearIfMatches) return store.clearIfMatches(expected.recordId);
    const disk = readRecord(await store.load());
    if (!matches(disk, expected)) return false;
    await store.clear();
    return true;
  };

  const reset = async (disconnect = true, recovery?: typeof pendingRecovery, sessionExpired = false): Promise<void> => {
    sequence += 1;
    pendingRecovery = recovery;
    expired = sessionExpired;
    boundId = undefined;
    offlineId = undefined;
    catalog = undefined;
    if (disconnect) await detach();
    options.onChanged?.();
  };

  const currentRecord = async (): Promise<IdentifiedRecord | undefined> => {
    const record = await load();
    if (!record) return undefined;
    try {
      if (record.issuer === options.issuer()) return record;
    } catch {
      await runEffect(Effect.logWarning('Cloud issuer configuration unavailable; retaining stored account.'));
      return undefined;
    }
    if (await clearIfMatches(record)) await reset(boundId === record.recordId);
    return undefined;
  };
  const current = () => mutate(currentRecord);

  type Verification =
    | { state: 'offline' | 'service_unavailable' | 'session_expired' | 'access_revoked'; session?: undefined }
    | { state: 'live' | RecoveryReason; session: Session };
  const verify = async (record: IdentifiedRecord): Promise<Verification> => {
    const abort = new AbortController();
    const read = async (): Promise<Verification> => {
      const get = () => identity(record.issuer, NATIVE_SESSION, { cookie: record.cookie, signal: abort.signal });
      let response = await get();
      const forbidden = response.status === 403;
      if (forbidden) {
        await response.body?.cancel();
        response = await get();
      }
      if (response.status !== 200) {
        await response.body?.cancel();
        return {
          state:
            response.status === 401
              ? 'session_expired'
              : response.status === 403
                ? 'access_revoked'
                : 'service_unavailable',
        };
      }
      const session = sessionOf(await response.json().catch(() => undefined));
      if (session === null) return { state: 'session_expired' };
      if (!session) return { state: 'service_unavailable' };
      if (record.subject !== session.userId) return { state: 'identity_changed', session };
      return { state: forbidden || session.org !== record.org ? 'access_revoked' : 'live', session };
    };
    return runEffect(
      Effect.tryPromise({
        try: () => read(),
        catch: () => undefined,
      }).pipe(
        Effect.timeoutOption(Duration.millis(BOOTSTRAP_TIMEOUT_MS)),
        Effect.map((outcome): Verification => {
          if (Option.isSome(outcome)) return outcome.value;
          abort.abort();
          return { state: 'offline' };
        }),
        Effect.orElseSucceed((): Verification => ({ state: 'offline' })),
      ),
    );
  };

  let checking: { id: string; sequence: number; result: Promise<Verification> } | undefined;
  const verification = (record: IdentifiedRecord, version: number): Promise<Verification> => {
    if (checking?.id === record.recordId && checking.sequence === version) return checking.result;
    const result = verify(record).finally(() => {
      if (checking?.result === result) checking = undefined;
    });
    checking = { id: record.recordId, sequence: version, result };
    return result;
  };

  const revalidate = async (rejection?: { id: string; status: 401 | 403 }): Promise<CloudAccountStatus> => {
    for (;;) {
      const { record, version } = await mutate(async () => {
        const record = await currentRecord();
        if (!record && boundId !== undefined) await reset();
        return { record, version: sequence };
      });
      if (!record) return statusOf();
      const rejected = rejection?.id === record.recordId ? rejection.status : undefined;
      const outcome: Verification =
        rejected === 401 ? { state: 'session_expired' } : await verification(record, version);
      const status = await mutate<CloudAccountStatus | undefined>(async () => {
        if (version !== sequence || !matches(readRecord(await store.load()), record)) return undefined;
        const { session } = outcome;
        const state = rejected === 403 && outcome.state === 'live' ? 'access_revoked' : outcome.state;
        if (state === 'session_expired' || state === 'identity_changed' || state === 'access_revoked') {
          if (!(await clearIfMatches(record))) return undefined;
          await reset(
            true,
            session && state !== 'session_expired' ? { record, session, reason: state } : undefined,
            state === 'session_expired',
          );
          return !session && state === 'access_revoked' ? { ...statusOf(), verification: state } : statusOf();
        }
        offlineId = state === 'live' ? undefined : record.recordId;
        if (state !== 'live' || !session) return statusOf(record, state);
        if (boundId !== record.recordId && options.proxy?.ready?.() !== false) {
          await attach(record);
          boundId = record.recordId;
        }
        return session.orgs.length > 1
          ? { ...statusOf(record), orgs: structuredClone(session.orgs) }
          : statusOf(record);
      });
      if (status) return status;
    }
  };

  const orgPluginResponse = async <T>(
    prepare: (record: IdentifiedRecord) => {
      path: string;
      archive?: Uint8Array;
      read: (response: Response) => Promise<T>;
    },
    signal?: AbortSignal,
  ): Promise<T> => {
    const record = await current();
    if (!record?.org || record.cloud === false) throw new Error('Sign in to Po Cloud first.');
    if (offlineId === record.recordId) throw new Error('Po Cloud is offline. Try again when connected.');
    const { path, read, archive } = prepare(record);
    const response = await request(new URL(path, record.issuer), {
      ...(archive ? { method: 'POST', body: new Uint8Array(archive) } : {}),
      headers: {
        origin: APP_ORIGIN,
        cookie: record.cookie,
        'x-po-org': record.org,
        ...(archive ? { 'content-type': 'application/octet-stream', 'x-po-csrf': '1' } : {}),
        ...metadataHeaders(),
      },
      redirect: 'error',
      signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new OrgPluginLibraryError({ status: response.status });
    }
    const result = await read(response);
    const after = await current();
    if (
      !after ||
      after.recordId !== record.recordId ||
      after.issuer !== record.issuer ||
      after.cookie !== record.cookie ||
      after.org !== record.org
    )
      throw new Error('Account changed while reading plugins. Try again.');
    signal?.throwIfAborted();
    return result;
  };

  let pending: PendingSignIn | undefined;
  let signInGeneration = 0;
  const revoke = async (issuer: string, cookie: string): Promise<void> => {
    // Cancellation must not abort revocation of a session the issuer already created.
    try {
      const response = await identity(issuer, `${AUTH_BASE}/sign-out`, {
        body: {},
        cookie,
        signal: AbortSignal.timeout(5_000),
      });
      await response.body?.cancel();
    } catch (error) {
      // Best effort: local credentials are still discarded if the issuer is unavailable.
      await runEffect(
        Effect.logWarning(
          'Best-effort Po Cloud sign-out failed.',
          error instanceof Error ? error.message : String(error),
        ),
      );
    }
  };

  /** The person and org behind a new session, from the same bootstrap the phone app reads. */
  const finish = async (issuer: string, cookie: string, signal: AbortSignal): Promise<CloudSignInResult> => {
    const bootstrap = await identity(issuer, NATIVE_SESSION, { cookie, signal });
    if (bootstrap.status !== 200) throw await failure(bootstrap, 'Po Cloud could not be set up');
    const session = sessionOf(await bootstrap.json());
    if (!session?.org)
      throw new Error('Po Cloud has no team for this account yet. Open Po Cloud in your browser, then try again.');
    return commit(issuer, cookie, session, signal);
  };

  const commit = async (
    issuer: string,
    cookie: string,
    session: Session,
    signal: AbortSignal,
    recovery?: typeof pendingRecovery,
    source?: IdentifiedRecord,
  ): Promise<CloudSignInResult> => {
    if (!session.org) throw new Error('Choose a team first.');
    const record: IdentifiedRecord = {
      recordId: crypto.randomUUID(),
      cookie,
      org: session.org,
      subject: session.userId,
      issuer,
      email: session.email,
      ...(session.team ? { team: session.team } : {}),
      ...(session.cloud === false ? { cloud: false } : {}),
    };
    return mutate(async () => {
      const previous = await currentRecord();
      if (source && previous?.recordId !== source.recordId) throw new Error(SIGN_IN_REPLACED);
      if (recovery && (recovery !== pendingRecovery || previous || issuer !== options.issuer()))
        throw new Error(SIGN_IN_REPLACED);
      if (signal.aborted) throw new Error(SIGN_IN_CANCELLED);
      let attaching = false;
      try {
        await options.store.save(JSON.stringify(record));
        if (signal.aborted) throw new Error(SIGN_IN_CANCELLED);
        attaching = true;
        await attach(record);
        if (signal.aborted) throw new Error(SIGN_IN_CANCELLED);
        sequence += 1;
        pendingRecovery = undefined;
        expired = false;
        boundId = record.recordId;
        offlineId = undefined;
        catalog = undefined;
        const target = { recordId: record.recordId, issuer, cookie };
        // Desktop forwards the status over IPC. The main-process-only handle must not be serialized.
        const status = Object.defineProperty(statusOf(record), 'target', { value: target }) as CloudSignInResult;
        return status;
      } catch (error) {
        if (await clearIfMatches(record)) {
          if (previous) await store.save(JSON.stringify(previous));
          if (attaching) {
            if (previous) await attach(previous);
            else await detach();
          }
        }
        throw error;
      }
    });
  };

  let recovering = false;
  const recover = async (reason: RecoveryReason, org?: string): Promise<CloudAccountStatus> => {
    if (recovering) throw new Error('An account change is already in progress.');
    recovering = true;
    try {
      return await activate(reason, org);
    } finally {
      recovering = false;
    }
  };

  const activate = async (reason: RecoveryReason, org?: string): Promise<CloudAccountStatus> => {
    const recovery = pendingRecovery;
    if (!recovery && reason !== 'access_revoked') return account.status();
    const record = recovery?.record ?? (await current());
    if (!record || (recovery && recovery.reason !== reason) || record.issuer !== options.issuer())
      throw new Error(SIGN_IN_REPLACED);
    const live = recovery ? undefined : await verify(record);
    const session = recovery?.session ?? (live?.state === 'live' ? live.session : undefined);
    if (!session || (!recovery && (!org || (await current())?.recordId !== record.recordId)))
      throw new Error(SIGN_IN_REPLACED);
    const discard = () => {
      if (!recovery) throw new Error('Could not switch teams. Try again.');
      return mutate(async () => {
        if (pendingRecovery !== recovery) throw new Error(SIGN_IN_REPLACED);
        await reset(false);
        return statusOf();
      });
    };
    if (!session.orgs.length) return discard();
    const selected = org ?? session.org ?? (session.orgs.length === 1 ? session.orgs[0]?.org : undefined);
    if (!selected || !session.orgs.some((team) => team.org === selected)) throw new Error('Choose an authorized team.');
    const { issuer, cookie } = record;
    const signal = AbortSignal.timeout(BOOTSTRAP_TIMEOUT_MS);
    const response = await identity(issuer, AUTH_BASE + '/organization/set-active', {
      cookie,
      signal,
      body: { organizationId: selected },
    });
    await response.body?.cancel();
    if (response.status === 401) return discard();
    if (!response.ok && response.status !== 403 && response.status !== 404)
      throw new Error('Could not switch teams. Try again.');
    const checked = await verify({ ...record, subject: session.userId, org: selected });
    if (checked.state === 'offline' || checked.state === 'service_unavailable')
      throw new Error('Could not verify the team. Try again.');
    if (!response.ok || checked.state !== 'live') return discard();
    const result = await commit(issuer, cookie, checked.session, signal, recovery, recovery ? undefined : record);
    return { ...result, orgs: structuredClone(checked.session.orgs) };
  };

  const account: CloudAccount = {
    switchTeam: (org) => recover('access_revoked', org),
    acceptIdentityChange: (org) => recover('identity_changed', org),
    async signIn() {
      const generation = ++signInGeneration;
      pending?.abort.abort();
      pending = undefined;
      const issuer = options.issuer();
      const started = await identity(issuer, `${AUTH_BASE}/device/code`, { body: { client_id: DESKTOP_CLIENT_ID } });
      if (!started.ok) throw await failure(started, 'Po Cloud sign-in could not start');
      const body = (await started.json()) as Record<string, unknown>;
      if (generation !== signInGeneration) throw new Error(SIGN_IN_CANCELLED);
      const { device_code, user_code, verification_uri_complete, interval, expires_in } = body;
      if (
        typeof device_code !== 'string' ||
        typeof user_code !== 'string' ||
        typeof verification_uri_complete !== 'string'
      )
        throw new Error('Po Cloud returned an invalid sign-in.');
      // Only ever open a page on the issuer this build names.
      if (new URL(verification_uri_complete).origin !== issuer)
        throw new Error('Po Cloud returned an invalid sign-in.');
      const code = user_code.length === 8 ? `${user_code.slice(0, 4)}-${user_code.slice(4)}` : user_code;
      pending = {
        code,
        url: verification_uri_complete,
        deviceCode: device_code,
        intervalMs: (typeof interval === 'number' && interval > 0 ? interval : SLOW_DOWN_SECONDS) * 1000,
        expiresAt: Date.now() + (typeof expires_in === 'number' ? expires_in : 1800) * 1000,
        abort: new AbortController(),
      };
      const { url, expiresAt } = pending;
      // A refused launch keeps the code: the page shows the link to open by hand.
      const browserFailed = await options.openBrowser(url).then(
        () => false,
        () => true,
      );
      if (generation !== signInGeneration) throw new Error(SIGN_IN_CANCELLED);
      return { code, url, expiresAt, ...(browserFailed ? { browserFailed: true } : {}) };
    },

    async openSignIn(code) {
      if (code !== undefined && pending?.code !== code) throw new Error(SIGN_IN_REPLACED);
      if (pending === undefined) throw new Error('Start signing in first.');
      await options.openBrowser(pending.url);
    },

    async waitForSignIn(code) {
      const current = pending;
      if (code !== undefined && current?.code !== code) throw new Error(SIGN_IN_REPLACED);
      if (current === undefined) throw new Error('Start signing in first.');
      const issuer = options.issuer();
      for (;;) {
        await wait(current.intervalMs, current.abort.signal, runEffect);
        if (Date.now() >= current.expiresAt) break;
        const polled = await identity(issuer, `${AUTH_BASE}/device/token`, {
          body: { grant_type: DEVICE_GRANT, device_code: current.deviceCode, client_id: DESKTOP_CLIENT_ID },
        });
        if (polled.ok) {
          const cookie = sessionCookie(polled.headers);
          try {
            await polled.body?.cancel();
            if (current.abort.signal.aborted) throw new Error(SIGN_IN_CANCELLED);
            return await finish(issuer, cookie, current.abort.signal);
          } catch (error) {
            void revoke(issuer, cookie);
            throw error;
          } finally {
            if (pending === current) pending = undefined;
          }
        }
        if (current.abort.signal.aborted) throw new Error(SIGN_IN_CANCELLED);
        const { error } = (await polled.json().catch(() => ({}))) as { error?: unknown };
        if (error === 'authorization_pending') continue;
        if (error === 'slow_down') {
          current.intervalMs += SLOW_DOWN_SECONDS * 1000;
          continue;
        }
        if (pending === current) pending = undefined;
        if (error === 'access_denied') throw new Error('Sign-in was denied in the browser.');
        if (error === 'expired_token') break;
        throw new Error(`Po Cloud sign-in failed (${String(polled.status)})`);
      }
      if (pending === current) pending = undefined;
      throw new Error('The sign-in code expired. Start again.');
    },

    async cancelSignIn(code) {
      // A stale cancel must not abort a newer attempt.
      if (code !== undefined && pending?.code !== code) return;
      signInGeneration += 1;
      pending?.abort.abort();
      pending = undefined;
    },

    async signOut(target) {
      if (!target) await account.cancelSignIn();
      const revoked = await mutate(async () => {
        const recoveryRecord = pendingRecovery?.record;
        const record = target ?? (await load());
        const cleared = record !== undefined && (await clearIfMatches(record));
        if (target ? cleared && boundId === target.recordId : cleared || record === undefined) await reset();
        else if (cleared) options.onChanged?.();
        return record ?? recoveryRecord;
      });
      if (revoked) void revoke(revoked.issuer, revoked.cookie);
      return statusOf();
    },

    async status() {
      const status = await revalidate();
      if (status.signedIn) return status;
      // Pairing can use the native account only when this build names the selected issuer.
      try {
        return { ...status, issuer: options.issuer() };
      } catch {
        return status;
      }
    },

    restore: () => revalidate(),

    async listOrgPlugins(signal) {
      signal?.throwIfAborted();
      const record = await current();
      if (record && offlineId === record.recordId && catalog?.id === record.recordId)
        return structuredClone(catalog.value);
      if (!record) throw new Error('Sign in to Po Cloud first.');
      const list = (personal: boolean) =>
        orgPluginResponse(({ recordId, org, subject, issuer }) => {
          if (
            recordId !== record.recordId ||
            org !== record.org ||
            subject !== record.subject ||
            issuer !== record.issuer
          )
            throw new Error('Account changed while reading plugins. Try again.');
          return {
            path: personal ? PERSONAL_PLUGINS : ORG_PLUGINS,
            read: async (response) => {
              const releases = (await pluginPayload(response))?.releases;
              if (!Array.isArray(releases)) throw new Error('Po returned an invalid organization plugin library.');
              return releases.map((item) => pluginRelease(item, org, personal ? subject : undefined));
            },
          };
        }, signal);
      const releases = await list(false);
      try {
        releases.push(...(await list(true)));
      } catch (error) {
        if (!(error instanceof OrgPluginLibraryError && error.status === 404)) throw error;
      }
      const value = { origin: record.issuer, org: record.org, releases };
      catalog = { id: record.recordId, value: structuredClone(value) };
      return value;
    },
    uploadPersonalPlugin(archive, kind, format, signal) {
      return orgPluginResponse(({ org, subject }) => {
        if (
          (kind !== 'agent' && kind !== 'runtime') ||
          (format !== 'tgz' && format !== 'zip') ||
          !(archive instanceof Uint8Array) ||
          !archive.byteLength ||
          archive.byteLength > ORG_PLUGIN_MAX_ARCHIVE
        )
          throw new Error('Invalid personal plugin upload.');
        return {
          path: PERSONAL_PLUGINS + '?kind=' + kind + '&format=' + format,
          archive,
          read: async (response) => {
            const release = pluginRelease((await pluginPayload(response))?.release, org, subject);
            if (release.kind !== kind) throw new Error('Invalid personal plugin kind.');
            return release;
          },
        };
      }, signal);
    },
    downloadOrgPlugin(origin, pin, signal) {
      return orgPluginResponse(({ issuer, org, subject }) => {
        if (
          origin !== issuer ||
          !isOrgPluginPin(pin, org) ||
          (pin.personalOwner !== undefined && pin.personalOwner !== subject)
        )
          throw new Error('Invalid organization plugin release.');
        const { name, version, sha256, size, integrity } = pin;
        return {
          path: `${pin.personalOwner === undefined ? ORG_PLUGINS : PERSONAL_PLUGINS}/${encodeURIComponent(name)}/${encodeURIComponent(version)}/${sha256}/archive`,
          read: async (response) => {
            const bytes = await readBoundedBody(response.body, size);
            const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)));
            const received = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
            if (bytes.byteLength !== size || received !== sha256 || (await archiveIntegrity(bytes)) !== integrity)
              throw new Error('Organization plugin archive integrity mismatch.');
            return bytes;
          },
        };
      }, signal);
    },
    async enrollmentRequest(issuer, subject, path, body) {
      const approval = /^\/api\/auth\/devices\/approval\?code=[A-Za-z0-9_-]{16}$/.test(path);
      if (
        !(
          approval ||
          /^\/api\/auth\/(devices|devices\/enroll|devices\/approval|devices\/approval\/request|hubs\/claim)$/.test(
            path,
          ) ||
          /^\/api\/networks\/(own-hub-link|[A-Za-z0-9_-]{1,128}\/hosts)$/.test(path)
        ) ||
        (approval || path === '/api/auth/devices') !== (body === undefined)
      )
        throw new Error('Unsupported enrollment request.');
      const record = await current();
      if (
        !record?.cookie ||
        record.issuer !== issuer ||
        !subject ||
        record.subject !== subject ||
        offlineId === record.recordId ||
        (await verify(record)).state !== 'live'
      )
        throw new Error('Verify this account first.');
      const response = await identity(issuer, path, {
        cookie: record.cookie,
        body,
        signal: AbortSignal.timeout(10000),
      });
      if (response.status >= 500) throw new CloudEnrollmentUnavailable({ status: response.status });
      if (!response.ok || (await current())?.recordId !== record.recordId) throw new Error('Cloud refused enrollment.');
      return response.json();
    },
    async pairingProof(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid pairing request.');
      const { requestId, hostPublicKey } = value as Record<string, unknown>;
      if (
        Object.keys(value).length !== 2 ||
        typeof requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(requestId) ||
        typeof hostPublicKey !== 'string' ||
        !/^[A-Za-z0-9_-]{80,512}$/u.test(hostPublicKey)
      )
        throw new Error('Invalid pairing request.');
      const record = await current();
      if (record && offlineId === record.recordId) throw new Error('Verify your account before pairing.');
      if (!record?.cookie || !record.org) throw new Error('Sign in before pairing.');
      const response = await identity(record.issuer, AUTH_PAIRING_PROOF_PATH, {
        cookie: record.cookie,
        body: { requestId, hostPublicKey },
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw await failure(response, 'Po could not verify this pairing');
      const body = (await response.json()) as { proof?: unknown; expiresAt?: unknown } | null;
      if (
        !body ||
        typeof body.proof !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(body.proof) ||
        typeof body.expiresAt !== 'number' ||
        !Number.isSafeInteger(body.expiresAt) ||
        body.expiresAt <= 0
      )
        throw new Error('Po returned an invalid pairing proof.');
      const after = await current();
      if (
        !after ||
        after.recordId !== record.recordId ||
        after.issuer !== record.issuer ||
        after.cookie !== record.cookie ||
        after.org !== record.org
      )
        throw new Error('Account changed while pairing. Try again.');
      return { proof: body.proof, expiresAt: body.expiresAt };
    },

    async team(value) {
      const call = teamCallOf(value);
      const record = await current();
      if (!record || offlineId === record.recordId) throw new Error('Sign in to Po Cloud first.');
      const result = await teamRequestOver(
        async (input, init) => {
          const response = await request(input, init);
          if (response.status === 401 || response.status === 403)
            await revalidate({ id: record.recordId, status: response.status });
          return response;
        },
        record.issuer,
        {
          origin: APP_ORIGIN,
          cookie: record.cookie,
          ...metadataHeaders(),
        },
      )(call);
      // Desktop always works in one team; without it, the person signs in again and chooses another.
      if (/\/organization\/(?:delete|leave)$/u.test(call.path)) await account.signOut(record);
      // The account line names the team, so a rename is kept with the account.
      const renamed = call.path.endsWith('/organization/update')
        ? (call.body as { data?: { name?: unknown } } | undefined)?.data?.name
        : undefined;
      if (typeof renamed === 'string' && renamed !== '')
        await mutate(async () => {
          if (!matches(readRecord(await store.load()), record)) return;
          await store.save(JSON.stringify({ ...record, team: renamed }));
          sequence += 1;
        });
      return result;
    },
  };
  return account;
}
