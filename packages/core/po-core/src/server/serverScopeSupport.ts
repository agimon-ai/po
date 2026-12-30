import { DiReloadingError } from '@agimon-ai/po-di/lifecycle';
import { Context, Effect, Exit, Scope } from 'effect';

import { PluginMountError } from '../dataTypes/effectErrors';
import { admitEffectServerPlugin, type PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import type { LayerRecovery, LayerSnapshot } from '../extensions/layerRecovery';
import type { ServerMigrationSource } from '../schemas/hostServiceContracts';
import type { PoComputerUseHostBinding } from '../schemas/hubChannel';
import type { PoApiHandler, PoApiScope } from '../schemas/packageApi';
import type { PoPlatform } from '../schemas/platform';
import { type PoServerBundleEntry } from '../schemas/serverBundle';
import { PO_SERVER_HOST_CONTRACT, type PoServerHostService } from '../schemas/serverPlugin';
import {
  PO_SERVER_SCOPE_CONTRACT,
  PO_SERVER_SCOPE_LEVELS,
  type PoServiceBindingMetadata,
  type PoServiceContract,
} from '../schemas/serverScope';
import { isPoServiceTag, type AnyPoServiceTag } from '../schemas/serviceTag';
import { hostTelemetryContext } from '../services/hostTelemetry';
import { pluginInstallOrder } from '../services/pluginInstallOrder';
import { withTimeout } from './liveImport';
import { MigrationProvider, type MigrationPin } from './migrationProvider';
import {
  assertProviderSource,
  isAuthenticatedDbProvider,
  verifyMigrationSnapshot,
  migrationImport,
  loadServerPackages,
  type LoadServerPackagesOptions,
  type LoadedServerPackage,
} from './serverPackages';
import { startupInstallOrder } from './serverPluginGraph';
import type { BuildSelection } from './serverScopeRollback';
import type { GenerationActivityLedger } from './serverScopeStores';

/** Run initial scope admission for one composition without mounting plugins or binding a database. */
export async function loadServerMigrationSources(
  options: LoadServerPackagesOptions,
): Promise<readonly ServerMigrationSource[]> {
  const feed = new MigrationFeed();
  const sources = new Map<string, ServerMigrationSource>();
  for (const level of PO_SERVER_SCOPE_LEVELS) {
    const { packages } = await loadServerPackages(level, { ...options, retainCandidates: false });
    const scope = {};
    const admitted = packages.map((candidate) => ({ candidate, ...unpack(candidate) }));
    const batch = await feed.prepare(scope, level, new Map(), admitted, (message) => options.onNotice?.(message));
    for (const [name, source] of batch.sources) sources.set(name, source);
  }
  return [...sources.values()];
}

/** Whether `next` carries a migration contribution `previous` did not. */
export function addsMigrations(previous: ServerMigrationSource | undefined, next: ServerMigrationSource): boolean {
  const known = new Set((previous?.contributions ?? []).map((contribution) => JSON.stringify(contribution)));
  return next.contributions.some((contribution) => !known.has(JSON.stringify(contribution)));
}

/**
 * Whether `plugin` declares an exclusive root at `level` (`defineRoot({ exclusive: true })`): a database, a vault
 * or an environment that cannot run twice, so its swaps stop the old generation first.
 */
export function exclusiveAt(plugin: PoEffectServerPlugin, level: PoApiScope): boolean {
  return plugin[level]?.roots.some((root) => root.exclusive === true || root.handoffMode === 'exclusive') ?? false;
}

/** A workspace-only definition may have no session list. Its local layer still needs its declared grants. */
export function mountInjections(plugin: PoEffectServerPlugin, level: PoApiScope) {
  return (
    plugin.injects[level] ??
    (level === 'session' && !plugin.session && plugin.provides?.workspace?.length
      ? plugin.injects.workspace
      : undefined) ??
    []
  );
}

/** One feed per scope tree. Only install admission may add package sources. */
export class MigrationFeed extends MigrationProvider {
  async prepare(
    scope: object,
    level: PoApiScope,
    installed: ReadonlyMap<string, InstalledPackage>,
    admitted: Array<
      BuildSelection<object> & {
        fallbackIds?: readonly string[];
        candidate: PoEffectServerPlugin | LoadedServerPackage;
        declaration: PoServerBundleEntry | undefined;
        name: string;
      }
    >,
    notice: (message: string) => void,
    liveProvides?: (name: string) => readonly string[],
  ) {
    const ids = (tags: readonly AnyPoServiceTag[] | undefined) => (tags ?? []).map((tag) => tag.po.id);
    const candidates = admitted.map(({ plugin, name, declaration, fallbackIds }) => {
      const graph = declaration?.serverGraph?.scopes[level];
      return {
        name,
        provides: [
          ...new Set([
            ...(graph?.provides ?? [...ids(plugin.provides?.[level]), ...ids(plugin.publishes?.[level])]),
            ...(fallbackIds ?? []),
            ...(liveProvides?.(name) ?? []),
          ]),
        ],
        injects: (graph?.injects ?? ids(mountInjections(plugin, level))).filter((id) => !GENERATION_SERVICES.has(id)),
      };
    });
    const shared =
      installed.size === 0
        ? startupInstallOrder(
            admitted.map(({ declaration }) => declaration),
            candidates,
          )
        : undefined;
    let plan = shared ?? pluginInstallOrder(candidates);
    const rank = new Map(plan.order.map((name, index) => [name, index]));
    admitted.sort((left, right) => (rank.get(left.name) ?? -1) - (rank.get(right.name) ?? -1));
    for (const { path } of plan.cycles) notice(`server packages ${path.join(' -> ')} inject each other in a cycle.`);
    const prior = new Map(this.levels.get(scope));
    const sources = new Map<string, ServerMigrationSource>();
    const declarations = new Map<string, PoServerBundleEntry>();
    const changed = new Set<string>();
    const failures = new Map<string, unknown>();
    // Replacements whose migration source adds a contribution the previous source lacked: they run forward
    // SQL, so their swap stops the old generation first and their rollback is refused afterwards.
    const forward = new Set<string>();
    let providerArrives = false;
    for (const { candidate, plugin, name, conflict, declaration, selectedFrom } of admitted) {
      if (
        plan.refused.has(name) ||
        conflict ||
        selectedFrom !== undefined ||
        (!installed.has(name) && 'initiallyEligible' in candidate && candidate.initiallyEligible === false)
      )
        continue;
      if (isAuthenticatedDbProvider(level, name, plugin, declaration)) providerArrives = true;
      const load = declaration && migrationImport(declaration);
      if (!load || !declaration) {
        if (installed.get(name)?.plugin !== plugin && prior.has(name)) changed.add(name);
        continue;
      }
      try {
        assertProviderSource(name, plugin, declaration);
        await verifyMigrationSnapshot(declaration);
        const loaded = await load();
        if (installed.get(name) !== undefined && addsMigrations(prior.get(name), loaded)) forward.add(name);
        sources.set(name, loaded);
        declarations.set(name, declaration);
        changed.add(name);
      } catch (error) {
        if (declaration?.required) throw error;
        failures.set(name, error);
      }
    }
    for (const name of forward) {
      if (this.live || providerArrives) continue;
      forward.delete(name);
      changed.delete(name);
      sources.delete(name);
      failures.set(name, new Error(`database migrations for '${name}' cannot run: no database provider is live`));
    }
    // A DB that injects a later adapter must still precede legacy consumers without an explicit edge.
    // Move its prerequisites with it, and delay forward replacements behind other ready candidates.
    if (providerArrives || forward.size) {
      const prefix = new Set<string>();
      if (providerArrives) {
        const needed = new Set<string>();
        for (const { plugin, name } of [...admitted].reverse()) {
          if (name !== '@agimon-ai/po-db' && !ids(plugin.provides?.[level]).some((id) => needed.has(id))) continue;
          prefix.add(name);
          for (const id of ids(mountInjections(plugin, level))) if (!GENERATION_SERVICES.has(id)) needed.add(id);
        }
      }
      const priority = (name: string) => (prefix.has(name) ? 0 : forward.has(name) ? 2 : 1);
      if (shared && !forward.size) {
        // The DB prefix is closed over prerequisites. Stable partition keeps the shared order.
        admitted.sort((a, b) => priority(a.name) - priority(b.name));
      } else {
        candidates.sort((a, b) => priority(a.name) - priority(b.name));
        plan = pluginInstallOrder(candidates);
        plan.order.forEach((name, index) => rank.set(name, index));
        admitted.sort((left, right) => (rank.get(left.name) ?? -1) - (rank.get(right.name) ?? -1));
      }
    }
    // Inspection never exposes candidate sources to a concurrent refresh or same-batch DB mount.
    const verified = new Set<string>();
    const staged = new Set<string>();
    const leases = new Map<string, () => void>();
    const reserve = (name: string) => {
      if (changed.has(name) && !leases.has(name)) leases.set(name, this.reserve(scope, name, sources.get(name)));
    };
    const write = (name: string, source: ServerMigrationSource | undefined) => {
      const level = this.levels.get(scope) ?? new Map<string, ServerMigrationSource>();
      if (source) level.set(name, source);
      else level.delete(name);
      if (level.size) this.levels.set(scope, level);
      else this.levels.delete(scope);
    };
    return {
      plan,
      failures,
      forward,
      changed,
      sources,
      verify: async (name: string) => {
        const declaration = declarations.get(name);
        verified.delete(name);
        if (declaration) await verifyMigrationSnapshot(declaration);
        verified.add(name);
      },
      reserve,
      stage: (name: string, pin: MigrationPin | undefined, beforeApply?: () => void) =>
        this.serialize(async () => {
          if (!changed.has(name)) return;
          if (!verified.delete(name)) throw new Error('Migration source not revalidated');
          if (!pin && (forward.has(name) || this.live)) throw new Error('Missing database migration pin');
          pin?.check();
          reserve(name);
          beforeApply?.();
          staged.add(name);
          const source = sources.get(name);
          write(name, source);
          if (pin) await pin.refresh(source);
        }),
      rollback: (name: string) =>
        this.serialize(async () => {
          leases.get(name)?.();
          leases.delete(name);
          if (!staged.delete(name)) return;
          write(name, prior.get(name));
          await this.refresh();
        }),
    };
  }
}

/** A contract bound at one scope: the `PoScopeRuntime` holds the value, this keeps its provenance. */
export interface Binding {
  readonly name: string;
  readonly fallback?: true;
  readonly declaredScope?: 'workspace';
  readonly physicalScope?: 'session';
  readonly contract: PoServiceContract<unknown>;
  readonly metadata: PoServiceBindingMetadata;
  readonly value: unknown;
  /** Closing it removes the binding from the runtime and restores whatever it shadowed. */
  readonly lifetime: Scope.Closeable;
}

/** One mounted build of a package: what it injected, and how to end it. */
export interface Generation {
  readonly recovery: LayerRecovery;
  readonly borrowed: boolean;
  readonly injected: ReadonlyMap<string, number>;
  readonly exclusive: boolean;
  readonly token: symbol;
  readonly open: () => boolean;
  teardown(leaseDrainMs: number, timeoutMs: number): { drained: Promise<void>; remaining: Promise<void> };
}

export type RollbackRecipe = Pick<InstalledPackage, 'plugin' | 'declaration'> & { readonly snapshot?: LayerSnapshot };

export interface InstalledPackage {
  readonly plugin: PoEffectServerPlugin;
  readonly declaration?: PoServerBundleEntry;
  /** Undefined while it waits for a contract it injects. */
  generation: Generation | undefined;
}

/** What a scope's owner publishes for the packages installed at its level. */
export interface PoServerScopeHost {
  /** Stable host identity for rebinds without raw media arbitration (e.g. a Durable Object). */
  readonly mediaReleaseOwner?: object;
  readonly computerUse?: PoComputerUseHostBinding;
  /**
   * The level's mount table. A host that also routes requests (`createPoServerHost` does) answers
   * API requests for this level and every level below it that does not serve the API itself.
   */
  readonly host: PoServerHostService & { handlerFor?(basePath: string): PoApiHandler | undefined };
  /** Host capabilities published as `po/fs`, `po/shell`, `po/sqlite` and `po/session-storage`. */
  readonly platform: PoPlatform;
}

export type AnyContract = PoServiceContract<unknown> | AnyPoServiceTag;

export const HOST_METADATA: PoServiceBindingMetadata = {
  owner: { kind: 'host', packageName: null, origin: 'unknown' },
  contracts: [],
};

/** Every generation gets its own scope and host services; they are never looked up in the table. */
export const GENERATION_SERVICES = new Set([PO_SERVER_SCOPE_CONTRACT.name, PO_SERVER_HOST_CONTRACT.name]);

export const depth = (level: PoApiScope): number => PO_SERVER_SCOPE_LEVELS.indexOf(level);

export const describe = (error: unknown): string =>
  error instanceof AggregateError
    ? `${error.message}: ${error.errors.map(describe).join('; ')}`
    : error instanceof Error
      ? error.message
      : String(error);

/** A thrown value as an Error, keeping a non-Error value as its cause. */
export const asError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(describe(error), { cause: error });
export const nameOfContract = (contract: AnyContract): string =>
  isPoServiceTag(contract) ? contract.po.id : (contract as PoServiceContract<unknown>).name;

export const scopeOfContract = (contract: AnyContract): PoApiScope =>
  isPoServiceTag(contract) ? contract.po.scope : (contract as PoServiceContract<unknown>).scope;

export function contractsOf(plugin: PoEffectServerPlugin): readonly PoServiceContract<unknown>[] {
  return [...Object.values(plugin.provides ?? {}), ...Object.values(plugin.publishes ?? {})].flat().map((tag) => ({
    name: tag.po.id,
    scope: tag.po.scope,
    ...(tag.po.projectionOf ? { projectionOf: tag.po.projectionOf } : {}),
    ...(tag.po.description ? { description: tag.po.description } : {}),
  }));
}

/** Runs a scoped registration now, under `telemetry`; the returned function closes it once. */
export function hold(
  effect: Effect.Effect<void, never, Scope.Scope>,
  telemetry: Context.Context<never> = hostTelemetryContext(undefined),
): () => void {
  const lifetime = Scope.makeUnsafe();
  Effect.runSyncWith(telemetry)(Scope.provide(effect, lifetime));
  let open = true;
  return () => {
    if (!open) return;
    open = false;
    Effect.runSyncWith(telemetry)(Scope.close(lifetime, Exit.void));
  };
}

export function unpack(candidate: PoEffectServerPlugin | LoadedServerPackage): {
  plugin: PoEffectServerPlugin;
  declaration: PoServerBundleEntry | undefined;
  name: string;
} {
  const declaration = 'declaration' in candidate ? candidate.declaration : undefined;
  const plugin = admitEffectServerPlugin(
    'declaration' in candidate ? candidate.plugin : candidate,
    declaration?.serverGraph || declaration?.graphError !== undefined ? declaration : undefined,
  );
  return { plugin, declaration, name: declaration?.packageName ?? plugin.name };
}

/** Retire while the exact publication and grants are still usable. Only the wait is bounded. */
export function generationTeardown(
  ledger: GenerationActivityLedger,
  withdraw: (leaseDrainMs: number) => Promise<void>,
  cleanup: () => Promise<void>,
  notice: (message: string) => void,
): Generation['teardown'] {
  let closing: ReturnType<Generation['teardown']> | undefined;
  return (leaseDrainMs, timeoutMs) => {
    if (closing) return closing;
    let pending: Promise<void> | undefined;
    const drained = Promise.resolve().then(async () => {
      const retirement = ledger.retire(Date.now() + timeoutMs);
      if (retirement) {
        pending = retirement.pending;
        try {
          await withTimeout(pending, timeoutMs, 'handler retirement');
        } catch (error) {
          retirement.uncertain();
          notice(describe(error));
        }
      }
      await withdraw(leaseDrainMs);
    });
    const remaining = drained.then(async () => {
      // A failed retirement has already latched uncertainty. Its settlement is not
      // a reason to prevent a release-aware recovery after disposal succeeds.
      const [disposal] = await Promise.allSettled([cleanup(), pending]);
      if (disposal.status === 'rejected') throw disposal.reason;
    });
    return (closing = { drained, remaining });
  };
}

/** True when a post-timeout mount rejection came from our own abort/dispose rather than the package factory. */
export function isMountAborted(error: unknown, signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const cause = error instanceof PluginMountError ? error.cause : error;
  if (cause instanceof DiReloadingError) return true;
  if (cause === signal.reason) return true;
  return (
    cause instanceof Error && (cause.name === 'AbortError' || cause.message === 'All fibers interrupted without error')
  );
}

/** Match the nearest mounted API's parsed HTTP route contract for a request path. */
export function matchApiOperation(
  installed: Iterable<{
    readonly declaration?: {
      readonly apiContract?: {
        readonly http: readonly {
          readonly scope: string;
          readonly basePath?: string | undefined;
          readonly method: string;
          readonly path: string;
          readonly id: string;
        }[];
      };
    };
  }>,
  level: string,
  basePath: string,
  method: string,
  path: string,
): string | undefined {
  const segments = path.split('/');
  for (const { declaration } of installed) {
    const route = declaration?.apiContract?.http.find(
      (candidate) =>
        candidate.scope === level &&
        candidate.basePath === basePath &&
        candidate.method === method &&
        candidate.path.split('/').length === segments.length &&
        candidate.path
          .split('/')
          .every((part, index) => (part.startsWith(':') ? !!segments[index] : part === segments[index])),
    );
    if (route) return route.id;
  }
  return undefined;
}
