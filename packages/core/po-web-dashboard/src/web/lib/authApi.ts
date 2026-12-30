import { fetchWithStepUp } from '@agimon-ai/po-web-security/browser';

import {
  AUTH_LOGINS_API_ROUTE,
  AUTH_PROVIDERS_API_ROUTE,
  type AuthMethodType,
  type LoginFlowSnapshot,
  type ProviderAuthSummary,
} from '../../types/auth';
import { validProviderFeatures } from './providerRequests';
import { isSelfHostShell } from './selfHostShell';

type AuthError = { error: string; status?: number; code?: string };

export type ProvidersResult = { providers: ProviderAuthSummary[] } | AuthError;
export type LoginFlowResult = { flow: LoginFlowSnapshot } | AuthError;
export type LogoutResult = { ok: true } | AuthError;

export interface GatewaySettings {
  providers: { id: string; shared: boolean }[];
  peers: { hostId: string; machineName?: string; status: 'ok' | 'unreachable' | 'no-https' }[];
  /** The backend's caller locality decision, never inferred from the page URL. */
  editable?: boolean;
}

const GATEWAY_SETTINGS_ROUTE = '/api/plugins/gateway/settings';

/** A missing optional package is not a provider-auth failure. */
export async function readProviderSharing(): Promise<{ settings: GatewaySettings } | AuthError> {
  // A Worker has no local gateway, so the request could only 404.
  if (isSelfHostShell()) return { error: 'not-installed' };
  try {
    const response = await fetchWithStepUp(GATEWAY_SETTINGS_ROUTE);
    const body: unknown = await response.json().catch(() => undefined);
    if (response.status === 404) return { ...responseError(response, body), error: 'not-installed' };
    if (
      response.ok &&
      isRecord(body) &&
      Array.isArray(body.providers) &&
      Array.isArray(body.peers) &&
      body.providers.every(isSharingProvider) &&
      body.peers.every(isSharingPeer) &&
      (body.editable === undefined || typeof body.editable === 'boolean')
    )
      return { settings: { providers: body.providers, peers: body.peers, editable: body.editable } };
    return responseError(response, body);
  } catch {
    return { error: UNREACHABLE };
  }
}

export function writeProviderSharing(providerId: string, shared: boolean): Promise<LogoutResult> {
  return request(
    `/api/plugins/gateway/providers/${encodeURIComponent(providerId)}`,
    { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify({ shared }) },
    () => ({ ok: true as const }),
  );
}

const UNREACHABLE = 'The cockpit hub is unreachable.';
const JSON_HEADERS = { 'Content-Type': 'application/json' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSharingProvider(value: unknown): value is GatewaySettings['providers'][number] {
  return isRecord(value) && typeof value.id === 'string' && typeof value.shared === 'boolean';
}

function isSharingPeer(value: unknown): value is GatewaySettings['peers'][number] {
  return (
    isRecord(value) &&
    typeof value.hostId === 'string' &&
    (value.machineName === undefined || typeof value.machineName === 'string') &&
    (value.status === 'ok' || value.status === 'unreachable' || value.status === 'no-https')
  );
}

function isAuthType(value: unknown): value is AuthMethodType {
  return value === 'api_key' || value === 'oauth';
}

function isProvider(value: unknown): value is ProviderAuthSummary {
  if (!isRecord(value)) return false;
  const auth = value.authenticated;
  return (
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    validProviderFeatures(value.poFeatures) &&
    value.kind === undefined &&
    Array.isArray(value.methods) &&
    value.methods.every(
      (method: unknown) => isRecord(method) && isAuthType(method.type) && typeof method.label === 'string',
    ) &&
    (auth === undefined ||
      (isRecord(auth) && isAuthType(auth.type) && (auth.source === undefined || typeof auth.source === 'string')))
  );
}

function responseError(response: Response, body: unknown): AuthError {
  return {
    error:
      !response.ok && isRecord(body) && typeof body.error === 'string'
        ? body.error
        : `The hub answered ${response.status}.`,
    status: response.status,
    ...(isRecord(body) && typeof body.code === 'string' ? { code: body.code } : {}),
  };
}

export type ProviderKind = 'po-feature' | 'model' | 'unknown';

export function classifyProvider(
  result: ProvidersResult | readonly ProviderAuthSummary[] | null | undefined,
  providerId: string,
): ProviderKind {
  const providers: readonly ProviderAuthSummary[] = !result
    ? []
    : 'providers' in result
      ? result.providers
      : 'error' in result
        ? []
        : result;
  const provider = providers.find((entry) => entry.id === providerId);
  return provider ? (provider.kind === 'po-feature' ? 'po-feature' : 'model') : 'unknown';
}

/**
 * One shape for every provider-auth call: a network failure, a non-2xx
 * answer, and a 2xx body missing the expected field all come back as
 * `{ error }`, so the settings page has one branch to render.
 */
async function request<T>(
  input: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T | undefined,
): Promise<T | AuthError> {
  let response: Response;
  try {
    // Writing or clearing a provider credential redirects the machine's model
    // traffic, so a remote caller answers a passkey challenge for it first.
    response = await fetchWithStepUp(input, init);
  } catch {
    return { error: UNREACHABLE };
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
  return responseError(response, body);
}

const pickFlow = (body: Record<string, unknown>): { flow: LoginFlowSnapshot } | undefined =>
  isRecord(body.flow) ? { flow: body.flow as unknown as LoginFlowSnapshot } : undefined;

/** Every provider Pi knows on the hub's machine, with its auth state. */
export function listProviders(): Promise<ProvidersResult> {
  return request(AUTH_PROVIDERS_API_ROUTE, undefined, (body) =>
    Array.isArray(body.providers) && body.providers.every(isProvider) ? { providers: body.providers } : undefined,
  );
}

/** Starts a sign-in on the hub; the returned flow is then polled with readLogin. */
export function startLogin(providerId: string, type: AuthMethodType): Promise<LoginFlowResult> {
  return request(
    AUTH_LOGINS_API_ROUTE,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ providerId, type }) },
    pickFlow,
  );
}

export function readLogin(flowId: string): Promise<LoginFlowResult> {
  return request(`${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}`, undefined, pickFlow);
}

export function answerLogin(flowId: string, promptId: string, value: string): Promise<LoginFlowResult> {
  return request(
    `${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}/answer`,
    { method: 'POST', headers: JSON_HEADERS, body: JSON.stringify({ promptId, value }) },
    pickFlow,
  );
}

export function cancelLogin(flowId: string): Promise<LoginFlowResult> {
  return request(`${AUTH_LOGINS_API_ROUTE}/${encodeURIComponent(flowId)}`, { method: 'DELETE' }, pickFlow);
}

/** Removes the credential /login stored; environment variables are untouched. */
export function logoutProvider(providerId: string): Promise<LogoutResult> {
  return request(`${AUTH_PROVIDERS_API_ROUTE}/${encodeURIComponent(providerId)}`, { method: 'DELETE' }, () => ({
    ok: true as const,
  }));
}
