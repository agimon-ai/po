import {
  bindBrowserTransport,
  createSealedTransport,
  poRequestInit,
  SEALED_HTTP_REPLAY_WINDOW,
} from '@agimon-ai/po-web-security/browser';

import { REMOTE_CHANNEL_ROUTE, REMOTE_HTTP_ROUTE, type RemoteChannelScope } from '../../types/remoteChannel';

const resolveFetch = (
  input: RequestInfo | URL,
  init?: RequestInit,
  fetcher: typeof globalThis.fetch = globalThis.fetch,
) => fetcher(input, init);

/** Each concurrent transport owns independent nonce counters and a purpose-bound server channel. */
export const sealedSession = createSealedTransport();
export const sealedProtocolSession = createSealedTransport();
/** Single-host compatibility channel, owned by this dashboard composition. */
export const sealedHttpSession = createSealedTransport({ replayWindow: SEALED_HTTP_REPLAY_WINDOW });
bindBrowserTransport(sealedHttpSession);
sealedHttpSession.relayRequestsThrough(REMOTE_HTTP_ROUTE);

const SCOPED_TRANSPORTS = [
  ['session', sealedSession],
  ['protocol', sealedProtocolSession],
  ['http', sealedHttpSession],
] as const;

/** Stored after QR pairing or passkey sign-in so this tab can re-establish the ephemeral channel. */
const HOST_KEY_STORAGE = 'po.channelKey';

let restoration: Promise<boolean> | undefined;
let signInRequired = false;
const signInListeners = new Set<() => void>();

/** The existing connection-error surface owns the sign-in link. */
export function onSealedSignInRequired(listener: () => void): () => void {
  signInListeners.add(listener);
  return () => {
    signInListeners.delete(listener);
  };
}

function requireSignIn(): void {
  if (signInRequired) return;
  signInRequired = true;
  for (const [, transport] of SCOPED_TRANSPORTS) transport.invalidate();
  restoration = undefined;
  try {
    window.sessionStorage.removeItem(HOST_KEY_STORAGE);
  } catch {
    // Storage denied. The in-memory guard still prevents another restore.
  }
  for (const listener of signInListeners) listener();
}

for (const [, transport] of SCOPED_TRANSPORTS) transport.onAuthorizationFailure(requireSignIn);
export function rememberHostChannelKey(hostPublicKey: string): void {
  restoration = undefined;
  signInRequired = false;
  try {
    window.sessionStorage.setItem(HOST_KEY_STORAGE, hostPublicKey);
  } catch {
    // Storage denied; the channel lasts this page load only.
  }
}

export function rememberedHostChannelKey(): string | undefined {
  try {
    return window.sessionStorage.getItem(HOST_KEY_STORAGE) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Re-establishes the channel on load, if this device has a host key to use.
 *
 * Session storage rather than local: the channel is ephemeral by design, and a
 * key that outlived the tab would suggest a channel that no longer exists.
 */
async function establishSealedSession(): Promise<boolean> {
  const hostKey = rememberedHostChannelKey();
  if (hostKey === undefined) return false;

  for (const [scope, transport] of SCOPED_TRANSPORTS) {
    const clientPublicKey = await transport.connect(hostKey);
    if (clientPublicKey === undefined || !(await registerChannel(scope, clientPublicKey))) {
      // A remote page must never send plaintext while its next handshake is unavailable.
      for (const [, pending] of SCOPED_TRANSPORTS) pending.invalidate();
      restoration = undefined;
      return false;
    }
  }
  return true;
}

export function restoreSealedSession(refresh = false): Promise<boolean> {
  if (signInRequired) return Promise.resolve(false);
  if (refresh) restoration = undefined;
  restoration ??= establishSealedSession();
  return restoration;
}

export function resetSealedSessions(): void {
  for (const [, transport] of SCOPED_TRANSPORTS) transport.reset();
  restoration = undefined;
}

async function registerChannel(scope: RemoteChannelScope, clientPublicKey: string): Promise<boolean> {
  try {
    const response = await resolveFetch(
      REMOTE_CHANNEL_ROUTE,
      poRequestInit(REMOTE_CHANNEL_ROUTE, {
        method: 'POST',
        signal: AbortSignal.timeout(10_000),
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ scope, clientPublicKey }),
      }),
    );
    if (response.status === 401 || response.status === 403) requireSignIn();
    return response.ok;
  } catch {
    return false;
  }
}
