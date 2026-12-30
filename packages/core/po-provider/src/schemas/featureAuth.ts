import type { PoFeatureAuthError } from '../dataTypes/PoFeatureAuthError';

export const CODEX_PROVIDER_ID = 'openai-codex' as const;

export const PO_CODEX_BASE_SCOPES = ['openid', 'profile', 'email', 'offline_access'] as const;
export const PO_CODEX_CONNECTOR_SCOPES = ['api.connectors.read', 'api.connectors.invoke'] as const;

export type PoFeatureAuthProviderId = typeof CODEX_PROVIDER_ID;

export interface PoFeatureAuthFailure {
  readonly kind: 'sign_in_required' | 'missing_scope' | 'capability_unavailable';
  readonly providerId: PoFeatureAuthProviderId;
  readonly missingScopes?: readonly string[];
}

export function isPoFeatureAuthError(error: unknown): error is PoFeatureAuthError {
  if (!(error instanceof Error) || error.name !== 'PoFeatureAuthError') return false;
  const failure = (error as PoFeatureAuthError).authFailure;
  if (typeof failure !== 'object' || failure === null || Array.isArray(failure)) return false;
  const validKind =
    failure.kind === 'sign_in_required' ||
    failure.kind === 'missing_scope' ||
    failure.kind === 'capability_unavailable';
  const validProvider = failure.providerId === CODEX_PROVIDER_ID;
  const validScopes =
    failure.missingScopes === undefined ||
    (Array.isArray(failure.missingScopes) && failure.missingScopes.every((scope) => typeof scope === 'string'));
  return validKind && validProvider && validScopes;
}

/** Where a Po feature reads its shared subscription credential. */
export interface PoFeatureAuthSource {
  readonly providerId?: PoFeatureAuthProviderId;
  available(): boolean;
  getAuth(signal?: AbortSignal): Promise<{ auth: { apiKey?: string } } | undefined>;
}

export type PoFeatureScopeStatus = 'ready' | 'missing_scope' | 'signed_out';

export interface ProviderCapabilityRequest {
  readonly pluginId: string;
  readonly providerId: string;
  readonly capability: string;
  readonly scopes: readonly string[];
}

/** Tracks OAuth scopes requested by active host-side Po feature plugins. */
export interface ProviderCapabilities {
  requestScopes(
    providerId: string,
    scopes: readonly string[],
    requester: Pick<ProviderCapabilityRequest, 'pluginId' | 'capability'>,
  ): () => void;
  requestsFor(providerId: string): readonly ProviderCapabilityRequest[];
  scopesFor(providerId: string): readonly string[];
}

export function createProviderCapabilities(onChange?: () => void): ProviderCapabilities {
  const registrations = new Map<string, { request: ProviderCapabilityRequest; count: number }>();
  function requestsFor(providerId: string) {
    return [...registrations.values()]
      .map(({ request }) => request)
      .filter((request) => request.providerId === providerId);
  }
  return {
    requestScopes(providerId, scopes, { pluginId, capability }) {
      if (![providerId, pluginId, capability].every((id) => typeof id === 'string' && /^[a-zA-Z0-9@._/-]+$/.test(id))) {
        throw new Error('Invalid provider capability requester');
      }
      // RFC 6749 scope-token: visible ASCII except double quote and backslash.
      if (!scopes.length || scopes.some((scope) => typeof scope !== 'string' || !/^[!#-\x5B\x5D-~]+$/.test(scope))) {
        throw new Error('Invalid OAuth scope');
      }
      const request = Object.freeze({
        pluginId,
        providerId,
        capability,
        scopes: Object.freeze([...new Set(scopes)].sort()),
      });
      const key = JSON.stringify(request);
      const entry = registrations.get(key) ?? { request, count: 0 };
      entry.count++;
      registrations.set(key, entry);
      if (entry.count === 1) onChange?.();
      let disposed = false;
      return () => {
        if (disposed) return;
        disposed = true;
        if (--entry.count === 0) {
          registrations.delete(key);
          onChange?.();
        }
      };
    },
    requestsFor,
    scopesFor(providerId) {
      return [...new Set(requestsFor(providerId).flatMap((request) => request.scopes))].sort();
    },
  };
}
