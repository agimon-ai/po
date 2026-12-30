import { Deferred, Effect, Exit, Semaphore } from 'effect';

import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import { SiblingRegistryConflict } from '../dataTypes/serverScopeErrors';
import type { PoEffectServerPlugin } from '../extensions/effectServerPlugin';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { PoApiScope } from '../schemas/packageApi';
import type { PoServerBundleEntry } from '../schemas/serverBundle';
import { PO_SERVER_SCOPE_LEVELS } from '../schemas/serverScope';
import type { PoServerInstallOptions, PoServerPackageSettledReport } from '../types/server/serverScope';
import { mountInjections, type InstalledPackage } from './serverScopeSupport';

interface Startup {
  readonly name: string;
  readonly plugin: PoEffectServerPlugin;
  readonly declaration: PoServerBundleEntry | undefined;
  readonly required: boolean;
  readonly fallbackIds?: readonly string[];
  readonly selectedFrom?: unknown;
}

const MAX_STARTING = 8;

// Retry only a rolled-back sibling CAS loss. Serial barriers and replacements get no retries.
export async function mountStartup<T>(mount: () => Promise<T>, retries = 0): Promise<T> {
  for (;;) {
    try {
      return await mount();
    } catch (error) {
      if (!(error instanceof SiblingRegistryConflict) || retries-- <= 0) throw error;
    }
  }
}

function requiresBarrier({ plugin, required, name, selectedFrom, declaration }: Startup, level: PoApiScope) {
  return (
    required ||
    selectedFrom !== undefined ||
    Boolean(declaration?.migrations) ||
    name === '@agimon-ai/po-db' ||
    name === '@agimon-ai/po-mode' ||
    startupMetadata(plugin, level).exclusive
  );
}

// The definition identity changes on reload. Only retain static declarations, never effective
// fallback providers, installation barriers, ready handles or any resolved service.
interface StartupMetadata {
  readonly exclusive: boolean;
  readonly contributes: boolean;
  readonly injections: readonly string[];
  readonly provides: readonly string[];
}
const startupPlans = new WeakMap<PoEffectServerPlugin, Partial<Record<PoApiScope, StartupMetadata>>>();
function startupMetadata(plugin: PoEffectServerPlugin, level: PoApiScope): StartupMetadata {
  let plans = startupPlans.get(plugin);
  if (!plans) startupPlans.set(plugin, (plans = {}));
  const cached = plans[level];
  if (cached) return cached;
  const levels = PO_SERVER_SCOPE_LEVELS.slice(0, PO_SERVER_SCOPE_LEVELS.indexOf(level) + 1);
  return (plans[level] = {
    exclusive: levels.some((at) =>
      plugin[at]?.roots.some((root) => root.exclusive || root.handoffMode === 'exclusive'),
    ),
    contributes: levels.some((at) => {
      const definition = plugin[at];
      return (
        definition &&
        (Object.values(definition.contributions).some((members) => members.length > 0) ||
          definition.roots.some((root) => root.activities.length > 0))
      );
    }),
    injections: mountInjections(plugin, level).map((tag) => tag.po.id),
    provides: (plugin.provides?.[level] ?? []).map((tag) => tag.po.id),
  });
}
/** Entries arrive in the planner's provider-first order. Edges point only to earlier entries.
 * Keep contribution winners in preset order, but let unrelated roots publish as soon as ready.
 * A blocked consumer never occupies a worker. */
function startGroup<T extends Startup>(
  group: readonly T[],
  level: PoApiScope,
  start: (entry: T) => Promise<void | 'stop'>,
): Promise<void> {
  return runPoBoundaryPromise(
    Effect.gen(function* () {
      const semaphore = yield* Semaphore.make(MAX_STARTING);
      const producers = new Map<string, Deferred.Deferred<void, PoBoundaryFailure>>();
      const jobs: Array<Effect.Effect<void, PoBoundaryFailure>> = [];
      let surfaces: Deferred.Deferred<void, PoBoundaryFailure> | undefined;
      let failed = false;
      for (const entry of group) {
        const { contributes, injections, provides } = startupMetadata(entry.plugin, level);
        const needs = new Set<Deferred.Deferred<void, PoBoundaryFailure>>();
        for (const tag of injections) {
          const ready = producers.get(tag);
          if (ready) needs.add(ready);
        }
        if (contributes && surfaces) needs.add(surfaces);
        const done = Deferred.makeUnsafe<void, PoBoundaryFailure>();
        const job = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            Effect.gen(function* () {
              yield* Effect.forEach(Array.from(needs), (need) => Deferred.await(need), { concurrency: 'unbounded' });
              yield* Semaphore.withPermits(
                semaphore,
                1,
              )(
                Effect.gen(function* () {
                  if (failed) return;
                  yield* Effect.tryPromise({ try: () => start(entry), catch: poBoundaryFailure }).pipe(
                    Effect.tapError(() =>
                      Effect.sync(() => {
                        failed = true;
                      }),
                    ),
                    Effect.asVoid,
                  );
                }),
              );
            }),
          );
          yield* Deferred.done(done, exit);
          if (Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        });
        jobs.push(job);
        if (contributes) surfaces = done;
        for (const id of entry.fallbackIds ?? []) producers.set(id, done);
        for (const tag of provides) producers.set(tag, done);
      }
      // Never let a rejected initializer release the scope queue while sibling work is still live.
      const results = yield* Effect.forEach(jobs, (job) => Effect.exit(job), { concurrency: 'unbounded' });
      for (const result of results) {
        if (Exit.isFailure(result)) return yield* Effect.failCause(result.cause);
      }
    }),
  );
}

/** Replacements and other stateful transitions are barriers, including a forward migration's stop signal. */
export async function runScopeStartup<T extends Startup>(
  entries: readonly T[],
  level: PoApiScope,
  installed: Map<string, InstalledPackage>,
  serial: (entry: T) => boolean,
  options: PoServerInstallOptions,
  start: (entry: T, mountOptions: PoServerInstallOptions, retries?: number) => Promise<void | 'stop'>,
): Promise<void> {
  const group: T[] = [];
  const flush = async () => {
    if (group.length === 0) return;
    if (group.length === 1) await start(group[0]!, options);
    else {
      // Preserve the existing observer order without holding back ready services.
      const reports = new Map<string, PoServerPackageSettledReport>();
      const buffered = options.onPackageSettled
        ? { ...options, onPackageSettled: (r: PoServerPackageSettledReport) => reports.set(r.packageName, r) }
        : options;
      try {
        await startGroup(group, level, (entry) => start(entry, buffered, group.length - 1));
      } finally {
        // Keep enumeration and reverse teardown independent of asynchronous completion order.
        for (const { name } of group) {
          const entry = installed.get(name);
          if (!entry) continue;
          installed.delete(name);
          installed.set(name, entry);
        }
      }
      for (const { name } of group) {
        const report = reports.get(name);
        if (report) options.onPackageSettled?.(report);
      }
    }
    group.length = 0;
  };
  const repeated = new Set(entries.map(({ name }) => name)).size !== entries.length;
  for (const entry of entries) {
    if (repeated || installed.has(entry.name) || requiresBarrier(entry, level) || serial(entry)) {
      await flush();
      if ((await start(entry, options)) === 'stop') return;
    } else group.push(entry);
  }
  await flush();
}
