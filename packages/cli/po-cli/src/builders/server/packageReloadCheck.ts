import { Data, Deferred, Effect, Exit, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';
import { classifyPackageChange } from './watcherService';

/** A snapshot can detect drift, but only measured content can be approved for host reload. */
export function packageDrift(
  scope: 'session' | 'workspace' | 'host',
  packageName: string,
  loaded: string | null,
  candidate: { identity: string; revision: string | null } | undefined,
) {
  const identity = candidate?.identity ?? null;
  const built = scope === 'host' ? (candidate?.revision ?? null) : identity;
  // Absence is a distinct operation. A present but unmeasured build must never authorize removal.
  const removalRevision = scope === 'host' && !candidate && loaded ? `remove:${loaded}` : undefined;
  return { packageName, loaded, built, changed: loaded !== identity, ...(removalRevision ? { removalRevision } : {}) };
}

/** Workspace copies can differ from live host packages. Only a matching pending host build needs a shared reload. */
export function validateWorkspaceReload(
  planned: ReadonlyMap<string, string>,
  hostSelection: ReadonlyMap<string, string>,
  liveHost: ReadonlyMap<string, string | null>,
) {
  for (const [name, next] of planned) {
    if (hostSelection.get(name) === next && liveHost.get(name) !== next)
      throw new Error(
        `'${name}' also changes the host. Use selfImprove.status({scope:'host'}) and request the owner-approved host reload; it includes matching workspace and session builds.`,
      );
  }
}
/** A shared reload follows only the same builds into its calling workspace/session.
 * Never import a different workspace copy on the strength of a host approval. */
export function matchingReloads(
  parent: ReadonlyMap<string, string>,
  selected: ReadonlyMap<string, string>,
  failed: ReadonlySet<string>,
): Map<string, string> {
  const matches = new Map<string, string>();
  for (const [name, identity] of parent) {
    if (!failed.has(name) && selected.get(name) === identity) matches.set(name, identity);
  }
  return matches;
}

/** Re-read after a tool-boundary wait. Never apply a later sync as part of the queued request. */
export function validateReloadSelection(expected: ReadonlyMap<string, string>, actual: ReadonlyMap<string, string>) {
  for (const [name, identity] of expected) {
    if (actual.get(name) !== identity)
      throw new Error(`Package '${name}' changed while reload was queued. Check status before reloading.`);
  }
}

/** One package entry a scope loads, identified by the URL its current content imports from. */
export interface ScopePackageIdentity {
  /** The resolved entry file, stable across rebuilds. */
  readonly module: string;
  /** Content-addressed import URL from `packageUrls`; a new URL means new content. */
  readonly url: string;
  /**
   * What else decides whether the scope loads this entry (ownership, selected preset). A
   * change remounts the scope without importing anything new.
   */
  readonly selection?: string;
  readonly contentRevision?: string | null;
  readonly authority?: number;
  readonly eligible?: boolean;
  readonly structural?: string;
  readonly election?: string;
  readonly reactive?: string;
  readonly presentation?: string;
  /** The package this entry belongs to, so a change can be reported and reloaded per package. */
  readonly packageName?: string;
}

export function revokedPackages(previous: Iterable<ScopePackageIdentity>, identities: readonly ScopePackageIdentity[]) {
  const revoked = new Set<string>();
  // A moved or deselected module must not hide an authority loss. This is
  // independent of the targeted rebuild set, which only limits new installs.
  const desired = new Map(identities.map((entry) => [entry.packageName, entry]));
  for (const before of previous) {
    if (!before.packageName || !before.authority) continue;
    const next = desired.get(before.packageName);
    if (!next || classifyPackageChange(before, next) === 'revoke') revoked.add(before.packageName);
  }
  return [...revoked];
}

export interface ScopeChange {
  readonly revoked?: readonly string[];
  readonly refresh?: readonly string[];
  /** No identities were recorded for this scope before. */
  readonly first: boolean;
  /** URLs that are new to the scope: added entries and entries whose content changed. */
  readonly changed: readonly string[];
  /** Entries whose URL is the same but whose selection changed. */
  readonly reselected: readonly string[];
  /** Entries the scope no longer loads. */
  readonly removed: readonly string[];
  /** Previously committed URLs that a newer URL of the same entry replaces. */
  readonly superseded: readonly string[];
  /** Packages with a changed, reselected, added or removed entry, for entries that name their package. */
  readonly changedPackages: readonly string[];
}

export interface PackageReloadCheck {
  /**
   * Compares a scope's current identities with the ones it last committed. Nothing is
   * recorded until `commit`, so a reload that fails is retried by the next check.
   */
  diff(scope: string, identities: readonly ScopePackageIdentity[], filterPackages?: ReadonlySet<string>): ScopeChange;
  /**
   * Records what the scope applied. A `held` module's new build did not apply, so it keeps its
   * previous identity (or none) and the next diff tries it again.
   */
  commit(
    scope: string,
    identities: readonly ScopePackageIdentity[],
    held?: ReadonlySet<string>,
    filterPackages?: ReadonlySet<string>,
  ): readonly string[];
  forget(scope: string): void;
}

export function createPackageReloadCheck(): PackageReloadCheck {
  const committed = new Map<string, ReadonlyMap<string, ScopePackageIdentity>>();
  const byModule = (identities: readonly ScopePackageIdentity[]) =>
    new Map(identities.map((identity) => [identity.module, identity]));
  return {
    diff(scope, identities, filterPackages) {
      const previous = committed.get(scope);
      // A targeted diff compares only the named packages; every other entry reads as its committed self.
      const inFilter = (identity: ScopePackageIdentity | undefined): boolean =>
        filterPackages === undefined ||
        (identity?.packageName !== undefined && filterPackages.has(identity.packageName));
      const current = byModule(
        identities.flatMap((identity) => {
          if (inFilter(identity)) return [identity];
          const before = previous?.get(identity.module);
          return before === undefined ? [] : [before];
        }),
      );
      if (filterPackages !== undefined && previous !== undefined)
        for (const [module, before] of previous)
          if (!current.has(module) && !inFilter(before)) current.set(module, before);
      const packagesOf = (modules: readonly string[]): string[] => [
        ...new Set(
          modules.flatMap((module) => {
            const name = current.get(module)?.packageName ?? previous?.get(module)?.packageName;
            return name === undefined ? [] : [name];
          }),
        ),
      ];
      if (previous === undefined)
        return {
          first: true,
          changed: [...new Set([...current.values()].map((identity) => identity.url))],
          reselected: [],
          removed: [],
          superseded: [],
          changedPackages: packagesOf([...current.keys()]),
        };
      const changedModules: string[] = [];
      const reselected: string[] = [];
      const revoked = revokedPackages(previous.values(), identities);
      const refresh: string[] = [];
      for (const [module, identity] of current) {
        const decision = classifyPackageChange(previous.get(module), identity);
        if (decision === 'unchanged') continue;
        if (decision === 'membership' || decision === 'structural') changedModules.push(module);
        else if (decision === 'election' || decision === 'reactive' || decision === 'presentation')
          refresh.push(module);
        else {
          reselected.push(module);
        }
      }
      const removedModules = [...previous.keys()].filter((module) => !current.has(module));
      return {
        first: false,
        ...(revoked.length ? { revoked } : {}),
        ...(refresh.length ? { refresh } : {}),
        changedPackages: packagesOf([...changedModules, ...reselected, ...removedModules]),
        changed: [...new Set(changedModules.map((module) => current.get(module)!.url))],
        reselected,
        removed: removedModules,
        superseded: [
          ...new Set(
            [...current.values()].flatMap((identity) => {
              const before = previous.get(identity.module)?.url;
              return before !== undefined && before !== identity.url ? [before] : [];
            }),
          ),
        ],
      };
    },
    commit(scope, identities, held, filterPackages) {
      const previous = committed.get(scope);
      const current = new Map<string, ScopePackageIdentity>();
      const superseded = new Set<string>();
      const targeted = (identity: ScopePackageIdentity) =>
        filterPackages === undefined ||
        (identity.packageName !== undefined && filterPackages.has(identity.packageName));
      for (const [module, before] of previous ?? [])
        if (!targeted(before) || held?.has(module)) current.set(module, before);
      for (const identity of identities) {
        if (!targeted(identity) || held?.has(identity.module)) continue;
        current.set(identity.module, identity);
        const before = previous?.get(identity.module);
        if (before !== undefined && before.url !== identity.url) superseded.add(before.url);
      }
      committed.set(scope, current);
      return [...superseded];
    },
    forget(scope) {
      committed.delete(scope);
    },
  };
}

/**
 * Imports each URL once per process.
 *
 * Package URLs are content-addressed, so a URL already imported is the same code: a
 * reload re-imports only the URLs whose content changed. Native `import()` caches by URL
 * too; this keeps that guarantee explicit and observable for the loaders that take an
 * `importer` seam. A failed import is not cached, so the poison set decides retries.
 */
export function createLiveModuleCache(
  importer: (url: string) => Promise<unknown> = (url) => import(url),
): (url: string) => Promise<unknown> {
  const modules = new Map<string, Promise<unknown>>();
  return (url) => {
    let module = modules.get(url);
    if (module === undefined) {
      module = importer(url);
      modules.set(url, module);
      module.catch(() => {
        if (modules.get(url) === module) modules.delete(url);
      });
    }
    return module;
  };
}

class ScopeCheckFailure extends Data.TaggedError('ScopeCheckFailure')<{ readonly cause: unknown }> {}

/** One active scope pass and one queued batch. Notifications during a rerun queue the next pass. */
export function createScopeCheckQueue<Source>(
  pass: (source: Source) => Promise<void>,
): (source: Source) => Promise<void> {
  let running = false;
  let pending:
    | { source: Source; deferred: Deferred.Deferred<void, ScopeCheckFailure>; promise: Promise<void> }
    | undefined;
  const drain = async (): Promise<void> => {
    running = true;
    while (pending !== undefined) {
      const batch = pending;
      pending = undefined;
      try {
        await pass(batch.source);
        Deferred.doneUnsafe(batch.deferred, Exit.void);
      } catch (error) {
        Deferred.doneUnsafe(batch.deferred, Exit.fail(new ScopeCheckFailure({ cause: error })));
      }
    }
    running = false;
  };
  return (source) => {
    if (pending === undefined) {
      const deferred = Deferred.makeUnsafe<void, ScopeCheckFailure>();
      const promise = cliHost.run(Deferred.await(deferred).pipe(Effect.result)).then((outcome) => {
        if (Result.isFailure(outcome)) throw outcome.failure.cause;
      });
      pending = { source, deferred, promise };
    }
    const promise = pending.promise;
    if (!running) void drain();
    return promise;
  };
}
