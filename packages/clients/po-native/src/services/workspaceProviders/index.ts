import {
  type FederationConsentCandidate,
  type FederationProvider,
  type FederationProviderConsent,
  t,
} from '@agimon-ai/po-core/native';
import type { AccountRecord, createAccountGrants, createAccountTrust } from '@agimon-ai/po-identity/account';
import { Result, Schema } from 'effect';

const encodeJson = Schema.encodeResult(Schema.fromJsonString(Schema.Unknown));
function providerScope(value: string): boolean {
  if (value === 'global') throw new Error("The 'global' scope was renamed to 'host'. Update this client.");
  return ['host', 'workspace', 'session'].includes(value);
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === 'string' && /^[a-z][a-z0-9.-]{0,63}$/.test(name));
function provider(value: unknown): value is FederationProvider {
  return (
    record(value) &&
    typeof value.hostId === 'string' &&
    typeof value.packageName === 'string' &&
    typeof value.version === 'string' &&
    typeof value.provenance === 'string' &&
    ['local', 'own', 'consented'].includes(value.provenance) &&
    typeof value.status === 'string' &&
    ['available', 'unavailable'].includes(value.status) &&
    (value.reason === undefined ||
      (typeof value.reason === 'string' &&
        ['manifest-missing', 'manifest-expired', 'consent-expired', 'roster-stale', 'host-removed'].includes(
          value.reason,
        ))) &&
    (value.expiresAt === undefined || (typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt))) &&
    Array.isArray(value.operations) &&
    value.operations.every(
      (op) => record(op) && typeof op.scope === 'string' && providerScope(op.scope) && names(op.names),
    )
  );
}

/** Absent on single-host compositions. Invalid rows never become actionable capabilities. */
export function parseWorkspaceProviders(body: unknown, workspaceId: string): FederationProvider[] | undefined {
  if (!record(body) || !Array.isArray(body.workspaces)) return undefined;
  const workspace = body.workspaces.find((item) => record(item) && item.id === workspaceId);
  return record(workspace) && Array.isArray(workspace.providers)
    ? workspace.providers.filter(provider).map((item) => ({
        ...item,
        operations: item.operations.map((op) => ({
          ...op,
          scope: op.scope,
        })),
      }))
    : undefined;
}
export function parseProviderNetwork(body: unknown): { hostId: string; networkId: string } | undefined {
  if (
    !record(body) ||
    !record(body.network) ||
    typeof body.network.hostId !== 'string' ||
    !body.network.hostId ||
    typeof body.network.networkId !== 'string' ||
    !body.network.networkId
  )
    return undefined;
  return { hostId: body.network.hostId, networkId: body.network.networkId };
}
export function parseConsentList(body: unknown): {
  consents: Pick<FederationProviderConsent, 'workspaceId' | 'providerHostId' | 'packageName' | 'expiresAt'>[];
  candidates: FederationConsentCandidate[];
} {
  if (!record(body) || !Array.isArray(body.consents) || !Array.isArray(body.candidates))
    throw new Error(t('native.workspaceProviders.invalid', 'The hub returned invalid provider permissions.'));
  const candidates = body.candidates.filter(
    (item): item is FederationConsentCandidate =>
      record(item) &&
      typeof item.hostId === 'string' &&
      typeof item.packageName === 'string' &&
      typeof item.version === 'string' &&
      typeof item.manifestExpiresAt === 'number' &&
      Number.isFinite(item.manifestExpiresAt) &&
      names(item.operations),
  );
  // Consents are only used as revocation identities, never as authorization evidence.
  const consents = body.consents.filter(
    (item): item is Pick<FederationProviderConsent, 'workspaceId' | 'providerHostId' | 'packageName' | 'expiresAt'> =>
      record(item) &&
      typeof item.workspaceId === 'string' &&
      typeof item.providerHostId === 'string' &&
      typeof item.packageName === 'string' &&
      typeof item.expiresAt === 'number' &&
      Number.isFinite(item.expiresAt),
  );
  return { consents, candidates };
}

export interface ProviderClientPorts {
  request(path: string, init?: RequestInit): Promise<Response>;
  account(): Promise<{ record: AccountRecord; token: string }>;
  trust: Pick<ReturnType<typeof createAccountTrust>, 'request'>;
  grants: Pick<ReturnType<typeof createAccountGrants>, 'providerConsent'>;
}
/** Bound to the workspace home transport, never the provider or last connected host. */
export function createWorkspaceProviderClient(
  ports: ProviderClientPorts,
  scope: { hostId: string; networkId: string; workspaceId: string },
) {
  const base = `/api/network/workspaces/${encodeURIComponent(scope.workspaceId)}/consents`;
  async function send(method: string, path: string, body?: string) {
    const account = await ports.account();
    const envelope = await ports.trust.request(account.record, account.token, {
      destinationHostId: scope.hostId,
      networkId: scope.networkId,
      workspaceId: scope.workspaceId,
      method,
      canonicalTarget: path,
      ...(body === undefined ? {} : { body }),
    });
    const response = await ports.request(path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-po-identity-token': account.token,
        'x-po-federation-envelope': Result.getOrThrow(encodeJson(envelope)),
      },
      ...(body === undefined ? {} : { body }),
    });
    if (!response.ok)
      throw new Error(
        method === 'GET'
          ? t('native.workspaceProviders.checkFailedStatus', 'Provider permission could not be checked ({status}).', {
              status: String(response.status),
            })
          : t('native.workspaceProviders.saveFailedStatus', 'Provider permission could not be saved ({status}).', {
              status: String(response.status),
            }),
      );
    return response;
  }
  return {
    async list() {
      return parseConsentList(await (await send('GET', base)).json());
    },
    async approve(candidate: Pick<FederationConsentCandidate, 'hostId' | 'packageName' | 'operations'>) {
      const { record } = await ports.account();
      const grants = await ports.grants.providerConsent(
        record.issuer,
        {
          networkId: scope.networkId,
          workspaceId: scope.workspaceId,
          callingHostId: scope.hostId,
          targetHostId: candidate.hostId,
          operations: candidate.operations,
        },
        candidate.packageName,
      );
      await send(
        'POST',
        base,
        Result.getOrThrow(encodeJson({ providerHostId: candidate.hostId, packageName: candidate.packageName, grants })),
      );
    },
    async revoke(providerHostId: string, packageName: string) {
      await send('DELETE', `${base}/${encodeURIComponent(providerHostId)}/${encodeURIComponent(packageName)}`);
    },
  };
}
