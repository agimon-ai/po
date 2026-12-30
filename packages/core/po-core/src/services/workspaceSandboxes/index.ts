import {
  PO_DEFAULT_SANDBOX,
  type PoWorkspaceSandboxes,
  type PoWorkspaceSandboxProvider,
} from '../../schemas/workspaceSandboxes';

const NO_PROVIDER = 'No sandbox provider is available.';

/** What `resolveDefaultSandbox` picks: a provider, a wait while a preferred one still checks, or why none can run. */
export type PoDefaultSandboxResolution =
  | { readonly kind: 'resolved'; readonly provider: PoWorkspaceSandboxProvider }
  | { readonly kind: 'pending' }
  | { readonly kind: 'unavailable'; readonly reason: string };

/**
 * An in-memory sandbox provider registry; `close` ends registration of new ids and keeps what was registered.
 * A provider registered before close may register again, which is how a reloaded package replaces itself.
 */
export function createWorkspaceSandboxRegistry(): PoWorkspaceSandboxes {
  const providers = new Map<string, PoWorkspaceSandboxProvider>();
  let closed: { ids: ReadonlySet<string>; onReplaced?: (provider: PoWorkspaceSandboxProvider) => void } | undefined;
  return {
    register(provider) {
      if (closed !== undefined && !closed.ids.has(provider.id))
        throw new Error(`Sandbox provider "${provider.id}" registered after the registry closed.`);
      if (provider.id === '') throw new Error('A sandbox provider needs an id.');
      if (provider.id === PO_DEFAULT_SANDBOX)
        throw new Error(`"${PO_DEFAULT_SANDBOX}" is reserved and cannot name a sandbox provider.`);
      if (providers.has(provider.id)) throw new Error(`Sandbox provider "${provider.id}" is already registered.`);
      providers.set(provider.id, provider);
      closed?.onReplaced?.(provider);
      return () => {
        if (providers.get(provider.id) === provider) providers.delete(provider.id);
      };
    },
    get: (id) => providers.get(id),
    list: () => [...providers.values()],
    close(onReplaced) {
      closed = { ids: new Set(providers.keys()), ...(onReplaced === undefined ? {} : { onReplaced }) };
    },
  };
}

/** Providers by priority, lowest first; equal or missing priorities keep registration order. */
export function sandboxProvidersByPriority(
  providers: readonly PoWorkspaceSandboxProvider[],
): PoWorkspaceSandboxProvider[] {
  return [...providers].sort(
    (a, b) => (a.priority ?? Number.POSITIVE_INFINITY) - (b.priority ?? Number.POSITIVE_INFINITY),
  );
}

/**
 * The provider the default sandbox means now. A preferred provider still checking makes the answer wait, so a
 * switch during hub start never stores a lower-priority provider for good. A provider without `availability`
 * counts as available.
 */
export function resolveDefaultSandbox(registry: PoWorkspaceSandboxes): PoDefaultSandboxResolution {
  let reason: string | undefined;
  for (const provider of sandboxProvidersByPriority(registry.list())) {
    if (provider.availability === undefined) return { kind: 'resolved', provider };
    const report = provider.availability();
    if (report === undefined) return { kind: 'pending' };
    if (report.available) return { kind: 'resolved', provider };
    reason ??= report.reason;
  }
  return { kind: 'unavailable', reason: reason ?? NO_PROVIDER };
}
