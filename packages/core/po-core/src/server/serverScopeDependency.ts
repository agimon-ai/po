import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoServerHostService } from '../schemas/serverPlugin';
import { contextFence, fenceHostApi, type PeerProfileLease } from '../services/hostServices/fence';
import type { PoScopeKey, PoScopeRuntime } from './effectScopeRuntime';
import type { canonical } from './serverScopeAccess';
import type { ScopePublication } from './serverScopeCandidate';
import type { Binding } from './serverScopeSupport';
import type { PoServerScopeTree } from './serverScopeTree';

export const DATABASE_BINDINGS = ['po/db-readiness', 'po/db', 'po/db-scoped', 'po/db-status'] as const;

/** Every database contract read at `key` must be the host's own binding. */
export function assertDatabaseBindings(runtime: PoScopeRuntime, key: PoScopeKey, host: PoScopeKey): void {
  for (const id of DATABASE_BINDINGS) {
    if (runtime.bindingVersion(key, id)?.bindingToken !== runtime.bindingVersion(host, id)?.bindingToken)
      throw new Error('Shadowed database binding: ' + id);
  }
}

/**
 * A session adapter can consume the same package's workspace output from the enclosing
 * layer. Waiting for our own unpublished output would deadlock an uncovered mount.
 */
export function requiredInjections(
  plugin: PoEffectServerPlugin,
  level: PoApiScope,
  tags: ReturnType<typeof canonical>[],
): ReturnType<typeof canonical>[] {
  if (level !== 'session' || !plugin.provides?.workspace?.length) return tags;
  return tags.filter(
    (tag) =>
      tag.scope !== 'workspace' ||
      !plugin.provides?.workspace?.some((item) => item.po.id === tag.name) ||
      plugin.injects.workspace?.some((item) => item.po.id === tag.name),
  );
}

/** The version of a contract a mount depends on: the staged binding of its publication, else the live one. */
export function resolveStagedDependency(
  contractId: string,
  input: {
    readonly ancestry: () => Iterable<PoServerScopeTree>;
    readonly publication: ScopePublication | undefined;
    readonly providerOf: (binding: Binding) => { readonly generationId: number } | undefined;
    readonly runtime: PoScopeRuntime;
    readonly key: PoScopeKey;
  },
) {
  const { publication, runtime, key } = input;
  if (publication) {
    for (const scope of input.ancestry()) {
      const staged = publication.overlay.get(scope)?.get(contractId);
      if (!staged || (scope.level === 'session' && staged.contract.scope === 'workspace' && !staged.fallback)) continue;
      return {
        contractId,
        scopeId: (scope as { key?: string }).key ?? scope.label,
        generationId: input.providerOf(staged)?.generationId ?? 0,
        structuralVersion: runtime.version(key, contractId),
      };
    }
  }
  const binding = runtime.bindingVersion(key, contractId);
  return (
    binding && {
      contractId,
      scopeId: binding.scopeId,
      generationId: binding.generationId,
      structuralVersion: binding.structuralVersion,
    }
  );
}

/** One generation's view of the server host, closed once that generation ends. */
export function fenceServerHost(
  original: PoServerHostService,
  input: {
    readonly open: () => boolean;
    readonly profiles: PeerProfileLease;
    readonly ledger: Parameters<typeof fenceHostApi>[3];
    readonly onMethod: (method: string, input: unknown) => void;
    readonly onChannel: () => void;
  },
): PoServerHostService {
  const { open, profiles, ledger } = input;
  const fence = contextFence(open, profiles, ledger);
  return {
    scope: original.scope,
    registerApi: (api) => original.registerApi(fenceHostApi(api, open, profiles, ledger)),
    registerMethod: (definition, handler) =>
      original.registerMethod(definition, (request, caller) => {
        input.onMethod(definition.method, request);
        return handler(request, caller);
      }),
    mounted: (...args) => original.mounted(...args),
    mountedChannels: (...args) => original.mountedChannels(...args),
    get context() {
      return fence(original.context);
    },
    registerChannel: (channel) => {
      const result = original.registerChannel(channel);
      input.onChannel();
      return result;
    },
  };
}

/** Only a workspace contract the package declares and implements may fall back to a session. */
export function assertWorkspaceProvider(
  plugin: PoEffectServerPlugin,
  name: string,
  tag: ReturnType<typeof canonical>,
): void {
  if (
    plugin.name !== name ||
    !plugin.workspace?.roots.length ||
    !plugin.provides?.workspace?.some((item) => item.po.id === tag.name && item.po.scope === 'workspace')
  )
    throw new Error('Invalid workspace provider: ' + tag.name);
}

/**
 * A concurrent session install can finish while this workspace is mounting. Never
 * publish over an unplanned fallback outside the locked handoff closure.
 */
export function assertNoConcurrentFallback(
  plugin: PoEffectServerPlugin,
  children: Iterable<PoServerScopeTree>,
  publication: ScopePublication | undefined,
): void {
  for (const tag of plugin.provides?.workspace ?? []) {
    for (const child of children) {
      if (!publication?.locked.has(child) && child.servesFallback(tag.po.id))
        throw new Error('Concurrent workspace fallback: ' + tag.po.id);
    }
  }
}

/** A contract that changed while the mount was building makes the mount stale. */
export function assertInjectedVersions(
  runtime: PoScopeRuntime,
  key: PoScopeKey,
  injected: ReadonlyMap<string, number>,
): void {
  for (const [contract, version] of injected) {
    if (runtime.version(key, contract) !== version)
      throw new Error(`Structural dependency changed during mount: ${contract}`);
  }
}
