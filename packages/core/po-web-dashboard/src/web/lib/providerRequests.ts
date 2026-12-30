import type { ProviderAuthSummary } from '../../types/auth';

type Translate = (key: string, fallback: string, values?: Record<string, string>) => string;

/** Optional on older hosts. Reject malformed attribution before it reaches either renderer. */
export function validProviderFeatures(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== 'object' || !('status' in value)) return false;
  if (value.status !== 'ready' && value.status !== 'missing_scope' && value.status !== 'signed_out') return false;
  if (!('requests' in value) || value.requests === undefined) return true;
  const strings = (input: unknown) =>
    Array.isArray(input) && input.length > 0 && input.every((item) => typeof item === 'string' && item.length > 0);
  return (
    Array.isArray(value.requests) &&
    value.requests.every(
      (request) =>
        request && typeof request.capability === 'string' && strings(request.pluginIds) && strings(request.scopes),
    )
  );
}

/** Navigation and onboarding only. Never alias a destructive API operation. */
export function providerTarget(id: string): string {
  return id;
}

export function providerSetupReady(provider: ProviderAuthSummary): boolean {
  return (
    !!provider.authenticated &&
    (provider.id !== 'openai-codex' || !provider.poFeatures || provider.poFeatures.status === 'ready')
  );
}

/** Render requesters, never a claim about what the account granted. */
export function providerRequestText(provider: ProviderAuthSummary, t: Translate): string {
  const requests = provider.poFeatures?.requests;
  if (provider.id !== 'openai-codex' || !requests?.length) return '';
  const names = new Map([
    ['@agimon-ai/po-web-search', t('providers.requests.search', 'Web Search')],
    ['@agimon-ai/po-image-gen', t('providers.requests.images', 'Image Generation')],
    ['@agimon-ai/po-voice', t('providers.requests.voice', 'Voice')],
  ]);
  const order = [...names.keys()];
  return requests
    .map(({ pluginIds, capability, scopes }) => {
      const ids = new Set(pluginIds);
      const labels = [...order.filter((id) => ids.has(id)), ...pluginIds.filter((id) => !names.has(id))].map(
        (id) => names.get(id) ?? id,
      );
      const plugins =
        labels.length === 1
          ? labels[0]!
          : labels.length === 2
            ? t('providers.requests.pair', '{first} and {last}', { first: labels[0]!, last: labels[1]! })
            : t('providers.requests.list', '{first}, and {last}', {
                first: labels.slice(0, -1).join(', '),
                last: labels[labels.length - 1]!,
              });
      const access =
        capability === 'connectors' &&
        scopes.length === 2 &&
        scopes.includes('api.connectors.read') &&
        scopes.includes('api.connectors.invoke')
          ? t('providers.requests.connectors', 'connector read and invoke access')
          : scopes.join(', ');
      return labels.length === 1
        ? t('providers.requests.one', '{plugins} requests {access}.', { plugins, access })
        : t('providers.requests.many', '{plugins} request {access}.', { plugins, access });
    })
    .join(' ');
}
