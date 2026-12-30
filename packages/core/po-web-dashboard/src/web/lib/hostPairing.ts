import { createSealedTransport, poRequestInit, SEALED_HTTP_REPLAY_WINDOW } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import { isHostId } from './hostIdentity';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

export interface PairingHost {
  hostKey: string;
  origin: string;
  label: string;
}
export interface PairingAccountStatus {
  signedIn: boolean;
  issuer?: string;
  org?: string;
  email?: string;
}
export interface PairingAccount {
  state(): Promise<{ account: PairingAccountStatus; pending?: { code: string; url: string }; error?: string }>;
  signIn(): Promise<{ code: string; url: string }>;
  cancel(): Promise<void>;
  signOut(): Promise<void>;
  proof(request: { requestId: string; hostPublicKey: string }): Promise<{ proof: string; expiresAt: number }>;
  team(): Promise<unknown>;
}
export interface DesktopPairingBridge {
  status(): Promise<PairingAccountStatus>;
  signIn(): Promise<{ code: string; url: string }>;
  /** With `code`, these act only on that attempt, so pairing never touches a sign-in another page started. */
  openSignIn(code: string): Promise<void>;
  waitForSignIn(code: string): Promise<PairingAccountStatus>;
  cancelSignIn(code: string): Promise<void>;
  pairingProof?: PairingAccount['proof'];
  team?: (call: unknown) => Promise<unknown>;
}

/** Apply the same issuer boundary to restored, copied and opened sign-in links. */
export function isHostSignInUrl(host: PairingHost, value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && url.origin === host.origin;
  } catch {
    return false;
  }
}

/** Select once, never borrow a cookie or proof from another issuer, including while signed out. */
export async function selectedHostAccount(
  host: PairingHost,
  browser: PairingAccount,
  desktop?: DesktopPairingBridge,
): Promise<{ account: PairingAccount; desktop: boolean }> {
  const status = await desktop?.status();
  if (
    !desktop ||
    status?.issuer !== host.origin ||
    (status.signedIn && !status.org) ||
    !desktop.pairingProof ||
    !desktop.team
  )
    return { account: browser, desktop: false };
  const proof = desktop.pairingProof;
  const team = desktop.team;
  let pinned = status.signedIn ? status : undefined;
  let pending: { code: string; url: string } | undefined;
  let error: string | undefined;
  let generation = 0;
  let signingIn = false;
  const checked = async (requireSignIn = true) => {
    const current = await desktop.status();
    if (
      current.issuer !== host.origin ||
      (requireSignIn && (!current.signedIn || !current.org)) ||
      (pinned && (!current.signedIn || current.org !== pinned.org || current.email !== pinned.email))
    )
      throw new Error('Your Desktop account changed. Reopen pairing for this host.');
    if (current.signedIn && current.org) pinned ??= current;
    return current;
  };
  const cancel = async () => {
    generation += 1;
    const code = pending?.code;
    pending = undefined;
    error = undefined;
    if (signingIn) {
      signingIn = false;
      // Before the start returns there is no code yet; signIn cancels it once it arrives.
      if (code !== undefined) await desktop.cancelSignIn(code);
    }
  };
  return {
    desktop: true,
    account: {
      state: async () => ({ account: await checked(false), pending, error }),
      signIn: async () => {
        // Own the attempt before the first await, so a dismissal during the status read never starts one.
        const own = ++generation;
        await checked(false);
        if (own !== generation) throw new Error('Sign-in was cancelled.');
        error = undefined;
        signingIn = true;
        const started = await desktop.signIn();
        if (own !== generation) {
          // Dismissed while starting: cancel only this attempt's code, never a newer one.
          await desktop.cancelSignIn(started.code);
          throw new Error('Sign-in was cancelled.');
        }
        if (!isHostSignInUrl(host, started.url)) {
          await desktop.cancelSignIn(started.code);
          throw new Error('Sign-in returned another issuer.');
        }
        pending = started;
        void desktop
          .waitForSignIn(started.code)
          .then(async () => {
            if (own !== generation) return;
            await checked();
            if (own === generation) {
              pending = undefined;
              signingIn = false;
            }
          })
          .catch((reason: unknown) => {
            // A superseded attempt ends as "was cancelled" or "was replaced"; the newer attempt reports its own outcome.
            if (own !== generation) return;
            pending = undefined;
            signingIn = false;
            error = reason instanceof Error ? reason.message : 'Sign-in failed.';
          });
        return started;
      },
      cancel,
      // A shared Desktop identity is owned by Account settings, not the selected host.
      signOut: cancel,
      proof: async (request) => {
        await checked();
        const result = await proof(request);
        await checked();
        return result;
      },
      team: async () => {
        await checked();
        const result = await team({ method: 'GET', path: '/api/auth/organization/get-full-organization' });
        await checked();
        return result;
      },
    },
  };
}

export type PairingRequest = (path: string, init?: RequestInit) => Promise<Response>;
export const pairingRequest: PairingRequest = (path, init) => resolveFetch(path, poRequestInit(path, init));

export function hostPairingPrefix(host: PairingHost): string {
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(host.hostKey) || host.hostKey === 'cloud')
    throw new Error('Invalid pairing proxy key.');
  const url = new URL(host.origin);
  if (url.protocol !== 'https:' || url.origin !== host.origin || url.username || url.password)
    throw new Error('Pairing requires the selected HTTPS host origin.');
  return `/hosts/${host.hostKey}`;
}

export async function pairingJson(request: PairingRequest, path: string, init?: RequestInit): Promise<unknown> {
  const response = await request(path, { credentials: 'same-origin', redirect: 'error', ...init });
  if (!response.ok) throw new Error(`Po could not finish pairing (${response.status}). Try again.`);
  return response.json();
}
export function pairingPost(body: unknown): RequestInit {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const key = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{80,512}$/u.test(value);

/** Account cookies stay in po-web's per-host process-only account, never in this object. */
export function createHostBrowserAccount(host: PairingHost, request: PairingRequest = pairingRequest): PairingAccount {
  hostPairingPrefix(host);
  const path = `/api/hosts/${host.hostKey}/account`;
  const call = (action: string, body: unknown = {}) => pairingJson(request, `${path}/${action}`, pairingPost(body));
  return {
    state: async () => (await pairingJson(request, path)) as Awaited<ReturnType<PairingAccount['state']>>,
    signIn: async () => (await call('sign-in')) as Awaited<ReturnType<PairingAccount['signIn']>>,
    cancel: async () => {
      await call('cancel');
    },
    signOut: async () => {
      await call('sign-out');
    },
    proof: async (body) => (await call('pairing-proof', body)) as Awaited<ReturnType<PairingAccount['proof']>>,
    team: () => call('team', { method: 'GET', path: '/api/auth/organization/get-full-organization' }),
  };
}

export interface HostPairingGrant {
  hostId: string;
  channelKey: string;
  signingKey: string;
  revision: number;
  fingerprint: string;
}

export async function signingFingerprint(publicKey: string): Promise<string> {
  const bytes = Uint8Array.from(atob(publicKey.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
  const hash = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** No global browser transport binding: each selected host owns three independent channels. */
export function createHostPairingChannels(host: PairingHost, request: PairingRequest = pairingRequest) {
  const prefix = hostPairingPrefix(host);
  const channels = {
    session: createSealedTransport(),
    protocol: createSealedTransport(),
    http: createSealedTransport({ replayWindow: SEALED_HTTP_REPLAY_WINDOW }),
  };
  channels.http.relayRequestsThrough(`${prefix}/api/remote/request`);
  const invalidate = () => {
    for (const transport of Object.values(channels)) transport.invalidate();
  };
  invalidate(); // Never permit unsealed fallback, even before the first handshake.
  const signInListeners = new Set<() => void>();
  const requireSignIn = () => {
    invalidate();
    for (const listener of signInListeners) listener();
  };
  for (const transport of Object.values(channels)) transport.onAuthorizationFailure(requireSignIn);
  let generation = 0;
  return {
    ...channels,
    onSignInRequired(listener: () => void): () => void {
      signInListeners.add(listener);
      return () => {
        signInListeners.delete(listener);
      };
    },
    invalidate() {
      generation += 1;
      invalidate();
    },
    async restore(grant: HostPairingGrant): Promise<void> {
      const own = ++generation;
      invalidate();
      try {
        for (const [scope, transport] of Object.entries(channels)) {
          const clientPublicKey = await transport.connect(grant.channelKey);
          if (own !== generation) throw new Error('This host connection was cancelled.');
          if (!clientPublicKey) throw new Error('This browser could not establish a sealed channel.');
          const response = await request(`${prefix}/api/remote/channel`, {
            ...pairingPost({ scope, clientPublicKey }),
            credentials: 'same-origin',
            redirect: 'error',
            signal: AbortSignal.timeout(10_000),
          });
          if (response.status === 401 || response.status === 403) requireSignIn();
          if (!response.ok) throw new Error('This host connection needs pairing again.');
          if (own !== generation) throw new Error('This host connection was cancelled.');
        }
      } catch (error) {
        invalidate();
        throw error instanceof Error ? error : new Error('This host connection failed.', { cause: error });
      }
    },
  };
}

/** Public trust metadata only, isolated by proxy mapping as well as canonical identity. */
export function hostPairingStorageKey(host: PairingHost): string {
  hostPairingPrefix(host);
  return `po.host-pairing:${host.hostKey}:${encodeURIComponent(host.origin)}`;
}
export function readHostPairing(host: PairingHost, storage: Pick<Storage, 'getItem'>): HostPairingGrant | undefined {
  try {
    const value: unknown = JSON.parse(storage.getItem(hostPairingStorageKey(host)) ?? 'null');
    return record(value) &&
      typeof value.hostId === 'string' &&
      isHostId(value.hostId) &&
      key(value.channelKey) &&
      key(value.signingKey) &&
      Number.isSafeInteger(value.revision) &&
      Number(value.revision) > 0 &&
      typeof value.fingerprint === 'string' &&
      /^[a-f0-9]{64}$/u.test(value.fingerprint)
      ? (value as unknown as HostPairingGrant)
      : undefined;
  } catch {
    return undefined;
  } // Denied or corrupt storage means pair again, not an unsealed fallback.
}

/** One attempt. Abort is checked after every external await, including bridges that ignore AbortSignal. */
export async function pairHost(options: {
  host: PairingHost;
  code: string;
  account: PairingAccount;
  signal: AbortSignal;
  request?: PairingRequest;
  waiting?: () => void;
}): Promise<HostPairingGrant> {
  const { host, account, signal } = options;
  const prefix = hostPairingPrefix(host);
  const request = options.request ?? pairingRequest;
  const check = () => signal.throwIfAborted();
  const json = async (path: string, init?: RequestInit) => {
    check();
    const value = await pairingJson(request, `${prefix}${path}`, { ...init, signal });
    check();
    return value;
  };
  check();
  const before = (await account.state()).account;
  check();
  if (!before.signedIn || before.issuer !== host.origin || !before.org)
    throw new Error('Sign in to this host and choose its team before pairing.');
  const team = await account.team();
  check();
  if (!record(team) || team.id !== before.org || !Array.isArray(team.members))
    throw new Error('Po could not verify the selected host team. Sign in again.');
  const claimed = await json('/api/remote/pair', pairingPost({ code: options.code.trim(), accountRequired: true }));
  if (
    !record(claimed) ||
    typeof claimed.requestId !== 'string' ||
    !/^[A-Za-z0-9_-]{1,128}$/u.test(claimed.requestId) ||
    !key(claimed.hostPublicKey) ||
    claimed.accountRequired !== true
  )
    throw new Error('The host returned an invalid account pairing request.');
  const proof = await account.proof({ requestId: claimed.requestId, hostPublicKey: claimed.hostPublicKey });
  check();
  if (!/^[a-f0-9]{64}$/u.test(proof.proof) || !Number.isSafeInteger(proof.expiresAt) || proof.expiresAt <= Date.now())
    throw new Error('Sign-in proof expired. Pair again.');
  const after = (await account.state()).account;
  check();
  if (!after.signedIn || after.issuer !== before.issuer || after.org !== before.org || after.email !== before.email)
    throw new Error('Your account changed while pairing. Try again.');
  await json('/api/remote/pair/account', pairingPost({ requestId: claimed.requestId, proof: proof.proof }));
  options.waiting?.();
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const approved = await json(`/api/remote/pair/status?request=${encodeURIComponent(claimed.requestId)}`);
    if (!record(approved)) throw new Error('Invalid host approval response.');
    if (approved.status === 'approved') {
      const federation = approved.federationHost;
      const trust = approved.bundleTrust;
      if (
        !record(federation) ||
        typeof federation.hostId !== 'string' ||
        !isHostId(federation.hostId) ||
        federation.hostPublicKey !== claimed.hostPublicKey ||
        !key(approved.hostPublicKey) ||
        !record(trust) ||
        !key(trust.publicKey) ||
        !Number.isSafeInteger(trust.revision) ||
        Number(trust.revision) < 1
      )
        throw new Error('The host returned invalid signing trust or identity. Pair again.');
      const fingerprint = await signingFingerprint(trust.publicKey);
      check();
      return {
        hostId: federation.hostId,
        channelKey: approved.hostPublicKey,
        signingKey: trust.publicKey,
        revision: Number(trust.revision),
        fingerprint,
      };
    }
    if (approved.status !== 'pending') throw new Error('This pairing expired or was denied. Enter a new host code.');
    await Effect.runPromise(
      Effect.callback<void, unknown>((resume) => {
        let settled = false;
        const cancel = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
          resume(Effect.fail(signal.reason));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', cancel);
          resume(Effect.void);
        }, 1_000);
        signal.addEventListener('abort', cancel, { once: true });
        if (signal.aborted) cancel();
        return Effect.sync(() => {
          clearTimeout(timer);
          signal.removeEventListener('abort', cancel);
        });
      }),
    );
    check();
  }
  throw new Error('This pairing expired. Enter a new host code.');
}
