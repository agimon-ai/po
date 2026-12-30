import { t } from '@agimon-ai/po-core/web';
import { browserTransport, fetchWithStepUpOutcome, type StepUpStatus } from '@agimon-ai/po-web-security/browser';

import {
  REMOTE_API_ROUTE,
  TRUSTED_DEVICES_ROUTE,
  type RemoteAccessSettings,
  type RemoteAccessStateView,
} from '../../../types/remoteAccess';

export type StateResult = { state: RemoteAccessStateView } | { error: string };
export type PairingResult =
  | {
      code: string;
      manualCode: string;
      invitationGeneration?: number;
      transport?: RemoteAccessStateView['transport'];
      pairUrl: string;
      expiresAt: string;
      publicKey: string;
      fingerprint: string;
      revision: number;
    }
  | { error: string };

const JSON_HEADERS = { 'Content-Type': 'application/json' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * One shape for every remote-access call, mirroring `authApi.ts`: a network
 * failure, a non-2xx answer, and a 2xx body missing what was asked for all come
 * back as `{ error }`, so the dialog has one branch to render.
 */
async function request<T>(
  input: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T | undefined,
  send: (input: string, init?: RequestInit) => Promise<Response> = (target, options) =>
    browserTransport.fetch(target, options),
): Promise<T | { error: string }> {
  let response: Response;
  try {
    response = await send(input, init);
  } catch {
    return { error: t('remote.ui.hubUnreachable', 'The cockpit hub is unreachable.') };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  if (response.ok && isRecord(body)) {
    const picked = pick(body);
    if (picked !== undefined) return picked;
  }
  if (isRecord(body) && typeof body.error === 'string') return { error: body.error };
  return { error: t('remote.ui.hubStatus', 'The hub answered {status}.', { status: response.status }) };
}

function pickState(body: Record<string, unknown>): { state: RemoteAccessStateView } | undefined {
  return isRecord(body.state) ? { state: body.state as unknown as RemoteAccessStateView } : undefined;
}

/** `refresh` asks the host to look for cloudflared and tailcat again, after the person installed one. */
export async function fetchRemoteState(refresh = false): Promise<StateResult> {
  return await request(refresh ? `${REMOTE_API_ROUTE}?refresh=1` : REMOTE_API_ROUTE, undefined, pickState);
}

export async function enableRemoteAccess(): Promise<StateResult> {
  return await request(`${REMOTE_API_ROUTE}/enable`, { method: 'POST' }, pickState);
}

export type RemoteRoute = 'relay' | 'tunnel';
const RELAY_SETUP_ROUTE = `${REMOTE_API_ROUTE}/relay`;
const CONTROL_HEADERS = { ...JSON_HEADERS, 'x-po-csrf': '1' };

function controlPath(path: string, route?: RemoteRoute): string {
  return `${REMOTE_API_ROUTE}${route ? `/${route}` : ''}/${path}`;
}

function controlInit(method: string, route?: RemoteRoute): RequestInit {
  return { method, ...(route ? { headers: CONTROL_HEADERS } : {}) };
}

export async function setRemoteConnection(route: RemoteRoute, enabled: boolean): Promise<StateResult> {
  return request(controlPath(enabled ? 'enable' : 'disable', route), controlInit('POST', route), pickState);
}

/** The tailnet name the host's Tailscale client reports, or null when it is missing or logged out. */
export async function detectTailscaleHostname() {
  return request(`${REMOTE_API_ROUTE}/tunnel/tailscale`, { headers: CONTROL_HEADERS }, (body) =>
    body.hostname === null || typeof body.hostname === 'string' ? { hostname: body.hostname } : undefined,
  );
}
export async function fetchRelaySetup() {
  return request(`${RELAY_SETUP_ROUTE}/state`, { headers: CONTROL_HEADERS }, (body) =>
    typeof body.linked === 'boolean' &&
    (body.origin === undefined || typeof body.origin === 'string') &&
    (body.active === undefined || typeof body.active === 'string')
      ? {
          linked: body.linked,
          link:
            body.linked &&
            typeof body.origin === 'string' &&
            typeof body.org === 'string' &&
            typeof body.host === 'string' &&
            typeof body.subject === 'string'
              ? { origin: body.origin, org: body.org, host: body.host, subject: body.subject }
              : undefined,
          restoreFailed: body.restoreFailed === true,
          origin: body.origin,
          active: body.active,
          independent: body.independent === true,
          state: pickState(body)?.state,
        }
      : undefined,
  );
}

export async function startRelayLink(origin: string) {
  return request(
    `${RELAY_SETUP_ROUTE}/start`,
    { method: 'POST', headers: CONTROL_HEADERS, body: JSON.stringify({ origin }) },
    (body) => {
      const cloud = URL.parse(origin);
      const url = typeof body.url === 'string' ? URL.parse(body.url) : null;
      return cloud?.protocol === 'https:' &&
        url?.origin === cloud.origin &&
        !url.username &&
        !url.password &&
        !url.hash &&
        typeof body.userCode === 'string' &&
        /^[A-Za-z0-9-]{4,16}$/u.test(body.userCode) &&
        url.searchParams.get('user_code') === body.userCode &&
        typeof body.expiresAt === 'number' &&
        Number.isSafeInteger(body.expiresAt) &&
        body.expiresAt > Date.now()
        ? { url: url.href, userCode: body.userCode, expiresAt: body.expiresAt }
        : undefined;
    },
  );
}

export async function finishRelayLink() {
  return request(`${RELAY_SETUP_ROUTE}/finish`, { method: 'POST', headers: CONTROL_HEADERS }, (body) =>
    body.status === 'pending' || body.status === 'linked' ? { status: body.status } : undefined,
  );
}

export async function enablePrivateRelay(): Promise<StateResult> {
  return setRemoteConnection('relay', true);
}

export async function disableRemoteAccess(): Promise<StateResult> {
  return await request(`${REMOTE_API_ROUTE}/disable`, { method: 'POST' }, pickState);
}

/** Mints the code the QR encodes. Each call retires the previous one. */
export async function mintPairingCode(route?: RemoteRoute): Promise<PairingResult> {
  return await request(controlPath('codes', route), controlInit('POST', route), (body) =>
    typeof body.pairUrl === 'string' &&
    typeof body.code === 'string' &&
    typeof body.manualCode === 'string' &&
    typeof body.expiresAt === 'string' &&
    typeof body.publicKey === 'string' &&
    typeof body.fingerprint === 'string' &&
    typeof body.revision === 'number'
      ? {
          code: body.code,
          manualCode: body.manualCode,
          ...(typeof body.invitationGeneration === 'number' &&
          Number.isSafeInteger(body.invitationGeneration) &&
          (body.transport === 'tunnel' || body.transport === 'lan' || body.transport === 'relay')
            ? { invitationGeneration: body.invitationGeneration, transport: body.transport }
            : {}),
          pairUrl: body.pairUrl,
          expiresAt: body.expiresAt,
          publicKey: body.publicKey,
          fingerprint: body.fingerprint,
          revision: body.revision,
        }
      : undefined,
  );
}

export async function approvePairing(requestId: string, route?: RemoteRoute): Promise<StateResult> {
  return request(
    controlPath(`pairing/${encodeURIComponent(requestId)}/approve`, route),
    controlInit('POST', route),
    pickState,
  );
}

export async function denyPairing(requestId: string, route?: RemoteRoute): Promise<StateResult> {
  return request(
    controlPath(`pairing/${encodeURIComponent(requestId)}/deny`, route),
    controlInit('POST', route),
    pickState,
  );
}

export async function revokeDevice(id: string, route?: RemoteRoute): Promise<StateResult> {
  return request(controlPath(`devices/${encodeURIComponent(id)}`, route), controlInit('DELETE', route), pickState);
}

/**
 * Removes a trusted native device and every live session it holds. A remote caller answers a step-up
 * first; `onStepUp` reports when the gesture starts and how it ended, so the page can say why nothing
 * happened instead of showing the hub's refusal.
 */
export async function revokeTrustedDevice(
  id: string,
  onStepUp?: (status: StepUpStatus | 'waiting') => void,
): Promise<StateResult> {
  return await request(
    `${TRUSTED_DEVICES_ROUTE}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
    pickState,
    async (target, options) => {
      const { response, stepUp } = await fetchWithStepUpOutcome(target, options, {
        onWaiting: () => onStepUp?.('waiting'),
      });
      if (stepUp) onStepUp?.(stepUp);
      return response;
    },
  );
}

/** Removes one registered passkey. Local-only on the hub, like registering one. */
export async function removePasskey(id: string): Promise<{ ok: true } | { error: string }> {
  return await request(
    `${REMOTE_API_ROUTE}/passkeys/${encodeURIComponent(id)}`,
    { method: 'DELETE', credentials: 'same-origin' },
    (body) => (body.ok === true ? { ok: true as const } : undefined),
  );
}

export async function saveRemoteSettings(
  patch: Partial<RemoteAccessSettings>,
): Promise<{ settings: RemoteAccessSettings } | { error: string }> {
  return await request(
    `${REMOTE_API_ROUTE}/settings`,
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(patch) },
    (body) => (isRecord(body.settings) ? { settings: body.settings as unknown as RemoteAccessSettings } : undefined),
  );
}
