import { t } from '@agimon-ai/po-core/native';
import { type ApiTransport, bindNativeApiTransport, isNativeApiTarget } from '@agimon-ai/po-core/web';
import { localHostId, splitHostId } from '@agimon-ai/po-web-dashboard/core';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import type { SealedHttpRequest } from '../../adapters/remoteHttp';
import { currentSession, fetchWithStepUp } from '../deviceTrust';

/**
 * The phone's answer to the browser's `sealedTransport.fetch`: a fetch-shaped call carried over the
 * sealed channel, with the Face ID step-up the cockpit's `fetchWithStepUp` performs. Bound behind
 * po-core's `nativeApiTransport`, which is what a generated native client and the host's own route
 * table call, and which refuses any target outside `/api` before it reaches here.
 */

const CONTENT_TYPE = 'content-type';
const FORM_CONTENT_TYPE = 'application/x-www-form-urlencoded;charset=UTF-8';

function abortError(signal: AbortSignal): Error {
  // React Native's AbortController drops the reason, so name the error the way fetch would.
  return signal.reason instanceof Error
    ? signal.reason
    : Object.assign(new Error('The request was cancelled.'), { name: 'AbortError' });
}

/** The bytes a sealed envelope carries. Refuses what it cannot carry rather than sending no body. */
async function sealedBody(body: RequestInit['body'], headers: Headers): Promise<string | Uint8Array | undefined> {
  if (body === undefined || body === null) return undefined;
  if (typeof body === 'string') return body;
  if (body instanceof URLSearchParams) {
    if (!headers.has(CONTENT_TYPE)) headers.set(CONTENT_TYPE, FORM_CONTENT_TYPE);
    return body.toString();
  }
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof Blob !== 'undefined' && body instanceof Blob && typeof body.arrayBuffer === 'function') {
    if (body.type !== '' && !headers.has(CONTENT_TYPE)) headers.set(CONTENT_TYPE, body.type);
    return new Uint8Array(await body.arrayBuffer());
  }
  throw new TypeError('A sealed request carries text, bytes or URL-encoded form data, not form parts or a stream.');
}

/**
 * Maps a fetch-shaped call onto one sealed exchange.
 *
 * A signal rejects the caller at once, but a sealed exchange already sent still completes at the
 * host, as it does for a tunnelled browser session: exchanges are serialized to keep nonce order.
 * The send receives the signal so it sends nothing further, such as a step-up retry, once aborted.
 */
export function createHostApiTransport(
  send: (request: SealedHttpRequest, signal?: AbortSignal) => Promise<Response>,
): ApiTransport {
  return async (input, init = {}) => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) throw abortError(signal);
    const headers = new Headers(init.headers);
    const metadata = clientMetadata();
    if (metadata) headers.set('x-po-client-metadata', metadata);
    else headers.delete('x-po-client-metadata');
    const body = await sealedBody(init.body, headers);
    if (signal?.aborted) throw abortError(signal);
    const pairs: [string, string][] = [];
    headers.forEach((value, name) => pairs.push([name, value]));
    const request: SealedHttpRequest = {
      method: init.method ?? 'GET',
      target: input,
      ...(pairs.length > 0 ? { headers: pairs } : {}),
      ...(body === undefined ? {} : { body }),
    };
    if (signal === undefined) return send(request);
    return Effect.runPromise(
      Effect.callback<Response, unknown>((resume) => {
        let settled = false;
        const finish = (effect: Effect.Effect<Response, unknown>) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resume(effect);
        };
        const onAbort = () => finish(Effect.fail(abortError(signal)));
        // Listen before sending: the send may abort synchronously, before it returns its promise.
        signal.addEventListener('abort', onAbort, { once: true });
        try {
          send(request, signal).then(
            (response) => finish(Effect.succeed(response)),
            (error) => finish(Effect.fail(error)),
          );
        } catch (error) {
          finish(Effect.fail(error));
        }
        return Effect.sync(() => signal.removeEventListener('abort', onAbort));
      }),
    );
  };
}

/** Strip UI ownership keys only at the owning host's HTTP boundary. */
export function hostApiPath(hostId: string, input: string): string {
  if (!isNativeApiTarget(input)) throw new Error('Expected a Po API route.');
  const queryAt = input.indexOf('?');
  const path = queryAt === -1 ? input : input.slice(0, queryAt);
  const parts = path.split('/');
  if (parts[2] === 'workspaces' && parts[3]) {
    parts[3] = encodeURIComponent(localHostId(hostId, decodeURIComponent(parts[3])));
    if (parts[4] === 'sessions' && parts[5])
      parts[5] = encodeURIComponent(localHostId(hostId, decodeURIComponent(parts[5])));
  }
  // Space reads name the qualified session: `/api/plugins/space/sessions/<session>/content`.
  if (parts[2] === 'plugins' && parts[3] === 'space' && parts[4] === 'sessions' && parts[5])
    parts[5] = encodeURIComponent(localHostId(hostId, decodeURIComponent(parts[5])));
  return parts.join('/') + (queryAt === -1 ? '' : input.slice(queryAt));
}

type Send = (request: SealedHttpRequest, signal?: AbortSignal, check?: () => void) => Promise<Response>;

// Po Cloud hosts are reached with the person's sign-in, not a paired sealed channel.
const cloudApis = new Map<string, Send>();
const providerNetworkCache = new Map<string, { hostId: string; networkId: string }>();

/** Names how a signed-in Po Cloud host is called. Returns the undo. */
export function bindCloudApi(hostId: string, send: Send): () => void {
  cloudApis.set(hostId, send);
  return () => {
    if (cloudApis.get(hostId) === send) {
      cloudApis.delete(hostId);
      providerNetworkCache.delete(hostId);
    }
  };
}

/**
 * One host's exchange: its paired sealed channel, or Po Cloud when the host is one or a paired computer runs
 * through it for now. With no host named and no computer paired, the only signed-in Po Cloud host answers.
 */
function sendTo(hostId?: string): Send {
  return (request, signal) => {
    // A named host bound to Cloud is reached through Cloud, even with a paired channel left from before.
    const cloud =
      hostId !== undefined
        ? cloudApis.get(hostId)
        : cloudApis.size === 1 && !currentSession()
          ? [...cloudApis.values()][0]
          : undefined;
    if (cloud) return cloud(request, signal);
    if (hostId !== undefined) return fetchWithStepUp(request, undefined, signal, hostId);
    return signal === undefined ? fetchWithStepUp(request) : fetchWithStepUp(request, undefined, signal);
  };
}

/** A composition's HTTP capability is permanently bound to the host that supplied its code. */
export function apiTransportForHost(hostId: string, options?: { pairedOnly: true; check?: () => void }): ApiTransport {
  const send: Send = options?.pairedOnly
    ? (request, signal) => {
        options.check?.();
        if (cloudApis.has(hostId))
          return Promise.reject(new Error(t('native.apiTransport.hostUnavailable', 'This host is unavailable.')));
        return fetchWithStepUp(request, undefined, signal, hostId);
      }
    : sendTo(hostId);
  const transport = createHostApiTransport(send);
  return (input, init) => {
    try {
      return transport(hostApiPath(hostId, input), init);
    } catch (error) {
      return Promise.reject(error);
    }
  };
}

/**
 * The Settings tab's calls to one host. Like the unnamed shell transport it may reach that host's
 * `/api/remote` routes (remote access, trusted devices), which a composition's transport refuses.
 */
export function settingsTransportForHost(hostId: string): ApiTransport {
  const shell = createHostApiTransport(sendTo(hostId));
  const scoped = apiTransportForHost(hostId);
  return (input, init) =>
    input === '/api/remote' || input.startsWith('/api/remote/') ? shell(input, init) : scoped(input, init);
}

/** Native plugins may name a connected host: paired, or reached through Po Cloud. Unknown hosts never fall back to another session. */
export function transportForHost(hostId: string): ApiTransport {
  return async (input, init) => {
    if (!currentSession(hostId) && !cloudApis.has(hostId))
      throw new Error(t('native.apiTransport.hostUnavailable', 'This host is unavailable.'));
    const request = apiTransportForHost(hostId);
    const workspace = /^\/api\/network\/workspaces\/([^/?]+)\/calendar\//u.exec(input)?.[1];
    if (!workspace) return request(input, init);
    // C8 sharing uses the account principal, not the layer-2 pairing credential.
    const { accountGrants, accountTrust, identityToken, signedInAccount } = await import('../accountClient');
    const { loadHost } = await import('../deviceTrust');
    const { parseProviderNetwork } = await import('../workspaceProviders');
    const host = await loadHost(hostId);
    if (!host?.person)
      throw new Error(t('native.apiTransport.calendarSignIn', 'Sign in before reading shared calendar events.'));
    const signedIn = await signedInAccount(host.person.issuer, host.person.subject);
    if (!signedIn)
      throw new Error(
        t(
          'native.apiTransport.calendarHostSignIn',
          'Sign in to this host’s account before reading shared calendar events.',
        ),
      );
    const { auth, record } = signedIn;
    if (!record)
      throw new Error(
        t('native.apiTransport.calendarApprove', 'Approve this phone before reading shared calendar events.'),
      );
    let network = providerNetworkCache.get(hostId);
    if (!network) {
      const metadata = await request('/api/compositions');
      network = metadata.ok ? parseProviderNetwork(await metadata.json()) : undefined;
      if (network) providerNetworkCache.set(hostId, network);
    }
    if (!network) throw new Error('This host has no network identity.');
    const token = await identityToken(auth, record, network.networkId);
    if (typeof init?.body !== 'string') throw new Error('A calendar request needs a JSON body.');
    let body = init.body;
    if (input.endsWith('/calendar/create')) {
      const payload = JSON.parse(body) as {
        destinationHostId?: string;
        input?: { event?: { target?: { hostId?: string }; destinationHostId?: string; grant?: unknown } };
      };
      const event = payload.input?.event;
      if (!event?.target || !payload.destinationHostId)
        throw new Error(
          t('native.apiTransport.calendarDestination', 'Choose a destination host before saving this event.'),
        );
      event.destinationHostId = payload.destinationHostId;
      event.target.hostId ??= network.hostId;
      if (payload.destinationHostId !== event.target.hostId) {
        const eventId = crypto.randomUUID();
        event.grant = await accountGrants.onJobCreated(record.issuer, `${payload.destinationHostId}/${eventId}`, {
          networkId: network.networkId,
          workspaceId: decodeURIComponent(workspace),
          callingHostId: payload.destinationHostId,
          targetHostId: event.target.hostId,
          operations: ['fire'],
          constraints: { package: '@agimon-ai/po-calendar', eventId },
        });
      }
      body = JSON.stringify(payload);
    }
    const envelope = await accountTrust.request(record, token, {
      destinationHostId: network.hostId,
      networkId: network.networkId,
      workspaceId: decodeURIComponent(workspace),
      method: init.method ?? 'POST',
      canonicalTarget: input,
      body,
    });
    const headers = new Headers(init.headers);
    headers.set('x-po-identity-token', token);
    headers.set('x-po-federation-envelope', JSON.stringify(envelope));
    return request(input, { ...init, headers, body });
  };
}

/**
 * Shell calls with qualified workspace paths (including session `/attachments` reads) and session-scoped Space reads
 * route by ownership, never by last connected host.
 */
const defaultTransport = createHostApiTransport(sendTo());
export const hostApiTransport: ApiTransport = (input, init) => {
  const owned =
    /^\/api\/workspaces\/([^/?]+)/u.exec(input)?.[1] ??
    /^\/api\/plugins\/space\/sessions\/([^/?]+)\//u.exec(input)?.[1];
  if (owned !== undefined) {
    try {
      const owner = splitHostId(decodeURIComponent(owned));
      if (owner) return apiTransportForHost(owner.hostId)(input, init);
    } catch (error) {
      return Promise.reject(error);
    }
  }
  return defaultTransport(input, init);
};
bindNativeApiTransport(hostApiTransport);

/** Pin the binding across body conversion, cookie lookup and response decoding. */
export function mutationTransport(hostId: string, cloud: boolean, validate: () => void) {
  const binding = cloudApis.get(hostId);
  const session = currentSession(hostId);
  const check = () => {
    validate();
    if (
      binding !== cloudApis.get(hostId) ||
      (cloud ? !binding : binding || !session || session.hostId !== hostId || session !== currentSession(hostId))
    )
      throw new Error('Host binding changed.');
  };
  check();
  const transport =
    cloud && binding
      ? createHostApiTransport((request, signal) => {
          check();
          return binding(request, signal, check);
        })
      : apiTransportForHost(hostId, { pairedOnly: true, check });
  return {
    check,
    send: (path: string, init: RequestInit) => transport(cloud ? hostApiPath(hostId, path) : path, init),
  };
}

/** Resolve the shell's default once. Never reselect it after asynchronous work. */
export function nativeMutationScope(owner?: string) {
  const hostId =
    owner ?? currentSession()?.hostId ?? (cloudApis.size === 1 ? cloudApis.keys().next().value : undefined);
  if (!hostId) throw new Error('Native requires an explicit host.');
  return cloudApis.has(hostId) ? { kind: 'cloud-host' as const, hostId } : { kind: 'paired-host' as const, hostId };
}
