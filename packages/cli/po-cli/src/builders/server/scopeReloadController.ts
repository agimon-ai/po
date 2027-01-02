import { cliHost } from '../../bin/hostBootstrap';
import { createScopeCheckQueue, type ScopeChange } from './packageReloadCheck';
import type { WatchChangeSource } from './watcherService';

/** Elections and metadata refreshes publish without entering the structural install path. */
export function requiresScopeReconcile(change: ScopeChange): boolean {
  return !!(change.changed.length || change.reselected.length || change.removed.length || change.revoked?.length);
}

/** The exclusive database handle backs long-lived stores that outlive a package swap. */
export function replacesHostDatabase(
  changed: readonly string[],
  installed: readonly string[],
  remounted: () => ReadonlySet<string> | undefined,
): boolean {
  const database = '@agimon-ai/po-db';
  return installed.includes(database) && (changed.includes(database) || remounted()?.has(database) === true);
}

export type ScopeCheckSource = WatchChangeSource | 'sync' | 'upm';

export type ScopeCheckStatus = 'unchanged' | 'updated' | 'deferred' | 'failed';

export interface ScopeCheckOutcome {
  readonly status: ScopeCheckStatus;
}

export interface SessionRefreshScope {
  /** True when the host scope check was deferred or failed, so no session should reload against a stale host scope. */
  readonly hostBlocked: boolean;
  /** Workspace IDs whose scope check was deferred or failed, so their sessions stay pending until retry. */
  readonly blockedWorkspaceIds: ReadonlySet<string>;
}

export interface ServedWorkspaceRef {
  readonly id: string;
  readonly root: string;
  readonly name?: string;
}

/** Retry publication only. A newer publication or pointer owns its own attempts. */
export async function refreshWithRecovery(
  refresh: () => Promise<boolean>,
  current: () => boolean,
  sameRevision: () => Promise<boolean>,
  notice: (message: string) => void,
): Promise<boolean> {
  for (const delay of [0, 100, 500]) {
    try {
      if (delay) {
        await cliHost.sleep(delay);
        if (!current() || !(await sameRevision())) return false;
      }
      if (!current()) return false;
      if (await refresh()) return current();
    } catch (error) {
      notice(`Web build check failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (!current()) return false;
  }
  return false;
}

export interface ScopeReloadHandlers {
  /** An explicit sync stages builds without approving replacement in live scopes. */
  readonly isStagedPointer?: (revision: string | undefined) => boolean;
  /** A pointer moved and its builds were left staged. */
  readonly onStagedPointer?: () => Promise<void>;
  /** A pass that throws never publishes readiness. */
  readonly onPassStarted?: (packages?: ReadonlySet<string>) => (scope: SessionRefreshScope) => void;
  readonly trackJob: <T>(name: string, run: () => Promise<T>) => Promise<T>;
  readonly publish?: (run: () => Promise<void>) => Promise<void>;
  readonly invalidateCaches: () => void;
  readonly readSyncRevision: () => Promise<string | undefined>;
  /** False keeps the pointer pending even if every server scope succeeded. */
  readonly refreshGlobalBuilds: (revision: string | undefined) => Promise<boolean | void>;
  readonly globalRoot: string;
  /** With `packages`, compares and installs only those packages (a targeted reload). */
  readonly checkHostScope: (root: string, packages?: ReadonlySet<string>) => Promise<ScopeCheckOutcome | void>;
  readonly listServedWorkspaces: () => readonly ServedWorkspaceRef[];
  readonly checkWorkspaceScope: (
    workspace: ServedWorkspaceRef,
    packages?: ReadonlySet<string>,
  ) => Promise<ScopeCheckOutcome | void>;
  readonly retryFailedAdmissions: () => Promise<void>;
  /** Republishes each live session's admitted settings; a malformed edit keeps that session's last good copy. */
  readonly refreshSessionSettings: (scope: SessionRefreshScope) => Promise<void>;
  /**
   * A targeted pass's session step: reloads only the named packages, and only in sessions whose live service graph
   * reaches them. Absent, the pass falls back to `refreshSessionSettings`.
   */
  readonly refreshSessionPackages?: (packages: ReadonlySet<string>, scope: SessionRefreshScope) => Promise<void>;
  /** Forgets cached builds of the named packages only; absent, a targeted pass invalidates every cache. */
  readonly invalidatePackages?: (packages: ReadonlySet<string>) => void;
  readonly recordScopeCheck: (event: {
    source: ScopeCheckSource;
    roots: number;
    durationMs: number;
    preparationMs: number;
    hostMs: number;
    workspacesMs: number;
    sessionsMs: number;
  }) => Promise<void>;
  readonly syncCheckpoint: (root: string, label: string, requestSync: boolean) => Promise<unknown>;
  readonly workspaceLabel: (root: string, name?: string) => string;
}

function readScopeCheckStatus(value: unknown): ScopeCheckStatus {
  if (typeof value === 'object' && value !== null && 'status' in value) {
    const status = (value as { status?: unknown }).status;
    if (status === 'unchanged' || status === 'updated' || status === 'deferred' || status === 'failed') {
      return status;
    }
  }
  return 'unchanged';
}

export interface ScopeReloadControllerOptions {
  readonly notice: (message: string) => void;
  readonly now?: () => number;
}

export interface ScopeReloadController {
  readonly bind: (handlers: ScopeReloadHandlers) => void;
  readonly checkAllScopes: (source: ScopeCheckSource) => Promise<void>;
  readonly pickUpSync: (source?: ScopeCheckSource) => Promise<void>;
  readonly pickUpChange: (source: WatchChangeSource) => void;
  /**
   * A watched edit of specific packages: reloads only those packages in the scopes that declare them and the sessions
   * that reach them, instead of a host-wide scope check. Runs on the same queue as full passes.
   */
  readonly pickUpPackages: (packages: readonly string[], source: WatchChangeSource) => void;
}

/**
 * Coordinates scope-check queuing, background sync pickup, and file-watcher reloads.
 * Changes arriving before `bind` are retained and replayed as soon as the runtime handlers are bound.
 */
export function createScopeReloadController(options: ScopeReloadControllerOptions): ScopeReloadController {
  const { notice, now = () => performance.now() } = options;
  let bound:
    | {
        readonly handlers: ScopeReloadHandlers;
        readonly checkAllScopes: (source: ScopeCheckSource) => Promise<void>;
        readonly checkPackages: (packages: readonly string[], source: ScopeCheckSource) => Promise<void>;
      }
    | undefined;
  let pendingSource: ScopeCheckSource | undefined;

  const runPickUpSync = async (source: ScopeCheckSource = 'sync'): Promise<void> => {
    if (bound === undefined) {
      if (pendingSource === undefined || source !== 'sync-pointer') pendingSource = source;
      return;
    }
    const { handlers, checkAllScopes } = bound;
    await checkAllScopes(source);
    await handlers.syncCheckpoint(handlers.globalRoot, 'The host scope', false);
    for (const workspace of handlers.listServedWorkspaces()) {
      await handlers.syncCheckpoint(workspace.root, handlers.workspaceLabel(workspace.root, workspace.name), false);
    }
  };

  const pickUpChange = (source: WatchChangeSource): void => {
    void runPickUpSync(source).catch((error: unknown) =>
      notice(`Extension reload failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  };

  return {
    bind(handlers) {
      let checkedRevision: string | undefined;
      let appliedRevision: string | undefined;
      // `packages` set: a targeted pass for those packages only; a full pass absorbs any pending targeted one.
      let pending: { source: ScopeCheckSource; pointerOnly: boolean; packages?: Set<string> } | undefined;
      const enqueue = createScopeCheckQueue(
        (request: { source: ScopeCheckSource; pointerOnly: boolean; packages?: Set<string> }) => {
          pending = undefined;
          const run = async () => {
            const packages = request.packages;
            // A pointer notification is not a pass until its revision actually changes.
            let settle = request.pointerOnly ? undefined : handlers.onPassStarted?.(packages);
            // Capture before the pass, so a pointer moving during work still gets a trailing pass.
            const revision = await handlers.readSyncRevision();
            if (request.pointerOnly && handlers.isStagedPointer?.(revision)) {
              await handlers.onStagedPointer?.();
              return;
            }
            if (request.pointerOnly && revision !== undefined && revision === checkedRevision) return;
            // A failed publication must not replay already applied scopes on a duplicate pointer.
            if (request.pointerOnly && revision !== undefined && revision === appliedRevision) {
              if ((await handlers.refreshGlobalBuilds(revision)) !== false) checkedRevision = revision;
              return;
            }
            if (packages === undefined) {
              checkedRevision = undefined;
              appliedRevision = undefined;
            }
            const started = now();
            let roots = 1;
            if (request.pointerOnly) settle = handlers.onPassStarted?.(packages);
            if (packages !== undefined && handlers.invalidatePackages !== undefined)
              handlers.invalidatePackages(packages);
            else handlers.invalidateCaches();
            const published = packages !== undefined || (await handlers.refreshGlobalBuilds(revision)) !== false;
            const prepared = now();
            const hostStatus = readScopeCheckStatus(await handlers.checkHostScope(handlers.globalRoot, packages));
            const hostChecked = now();
            const hostBlocked = hostStatus === 'deferred' || hostStatus === 'failed';
            const blockedWorkspaceIds = new Set<string>();
            if (!hostBlocked) {
              for (const workspace of handlers.listServedWorkspaces()) {
                roots += 1;
                const workspaceStatus = readScopeCheckStatus(await handlers.checkWorkspaceScope(workspace, packages));
                if (workspaceStatus === 'deferred' || workspaceStatus === 'failed') {
                  blockedWorkspaceIds.add(workspace.id);
                }
              }
              if (packages === undefined) await handlers.retryFailedAdmissions();
            }
            const workspacesChecked = now();
            const scope = { hostBlocked, blockedWorkspaceIds };
            settle?.(scope);
            if (!hostBlocked) {
              if (packages !== undefined && handlers.refreshSessionPackages !== undefined)
                await handlers.refreshSessionPackages(packages, scope);
              else await handlers.refreshSessionSettings(scope);
            }
            if (packages === undefined && !hostBlocked && blockedWorkspaceIds.size === 0) {
              appliedRevision = revision;
              if (published) checkedRevision = revision;
            }
            const finished = now();
            void handlers
              .recordScopeCheck({
                source: request.source,
                roots,
                durationMs: Math.round(finished - started),
                preparationMs: Math.round(prepared - started),
                hostMs: Math.round(hostChecked - prepared),
                workspacesMs: Math.round(workspacesChecked - hostChecked),
                sessionsMs: Math.round(finished - workspacesChecked),
              })
              .catch((error: unknown) => notice(`scope check telemetry failed: ${String(error)}`));
          };
          return handlers.trackJob('scope_check', async () => {
            if (!handlers.publish) return run();
            // Only a real pickup reserves the fence. Recheck inside it after waiting for wakes.
            if (request.pointerOnly) {
              const revision = await handlers.readSyncRevision();
              if (handlers.isStagedPointer?.(revision)) {
                await handlers.onStagedPointer?.();
                return;
              }
              if (revision !== undefined && revision === checkedRevision) return;
            }
            return handlers.publish(run);
          });
        },
      );
      const checkAllScopes = (source: ScopeCheckSource): Promise<void> => {
        if (pending === undefined) pending = { source, pointerOnly: source === 'sync-pointer' };
        else {
          if (source !== 'sync-pointer') pending.pointerOnly = false;
          // A full pass covers every package a pending targeted pass named.
          delete pending.packages;
        }
        return enqueue(pending);
      };
      const checkPackages = (packages: readonly string[], source: ScopeCheckSource): Promise<void> => {
        if (pending === undefined) pending = { source, pointerOnly: false, packages: new Set(packages) };
        else if (pending.packages !== undefined) for (const name of packages) pending.packages.add(name);
        return enqueue(pending);
      };
      bound = { handlers, checkAllScopes, checkPackages };
      if (pendingSource !== undefined) {
        const queued = pendingSource;
        pendingSource = undefined;
        void runPickUpSync(queued).catch((error: unknown) =>
          notice(`Extension reload failed: ${error instanceof Error ? error.message : String(error)}`),
        );
      }
    },
    checkAllScopes(source) {
      if (bound === undefined) {
        return Promise.reject(new Error('Scope reload controller is not bound yet.'));
      }
      return bound.checkAllScopes(source);
    },
    pickUpSync: runPickUpSync,
    pickUpChange,
    pickUpPackages(packages, source) {
      // Before binding, a targeted edit degrades to the full pickup that replays once handlers bind.
      if (bound === undefined) return pickUpChange(source);
      void bound
        .checkPackages(packages, source)
        .catch((error: unknown) =>
          notice(`Extension reload failed: ${error instanceof Error ? error.message : String(error)}`),
        );
    },
  };
}

export interface WatchedReloadTicket {
  readonly packages?: ReadonlySet<string>;
  readonly ready: () => boolean;
  /** Consume only at the point of no return, not while waiting for a tool boundary. */
  readonly beginReconcile: () => boolean;
}

/** Never wait for ancestor checks from inside a session boundary. A later covering pass retries stale intent. */
export function createWatchedReloads<T extends object>(
  current: (id: string) => T | undefined,
  workspace: (id: string) => string | undefined,
  reload: (id: string, ticket: WatchedReloadTicket) => Promise<void>,
) {
  let generation = 0;
  let settled: SessionRefreshScope | undefined;
  let coverage: ReadonlySet<string> | undefined;
  const invalidate = () => {
    generation++;
    settled = undefined;
  };
  const queues = new WeakMap<T, () => Promise<void>>();
  const pending = new WeakMap<T, WatchedReloadTicket>();
  return {
    invalidate,
    start(packages?: ReadonlySet<string>) {
      invalidate();
      const pass = generation;
      return (scope: SessionRefreshScope) => {
        if (generation !== pass) return;
        settled = scope;
        coverage = packages;
      };
    },
    enqueue(id: string, artifacts: T, packages?: ReadonlySet<string>) {
      const previous = pending.get(artifacts);
      const targets =
        packages === undefined || (previous && !previous.packages)
          ? undefined
          : new Set([...(previous?.packages ?? []), ...packages]);
      const pass = generation;
      const ticket: WatchedReloadTicket = {
        packages: targets,
        ready() {
          const workspaceId = workspace(id);
          const checked = coverage;
          return (
            current(id) === artifacts &&
            pending.get(artifacts) === ticket &&
            pass === generation &&
            settled !== undefined &&
            !settled.hostBlocked &&
            (workspaceId === undefined || !settled.blockedWorkspaceIds.has(workspaceId)) &&
            (checked === undefined || (targets !== undefined && [...targets].every((name) => checked.has(name))))
          );
        },
        beginReconcile: () => ticket.ready() && pending.delete(artifacts),
      };
      pending.set(artifacts, ticket);
      let queue = queues.get(artifacts);
      if (!queue) {
        queue = createScopeCheckQueue<void>(async () => {
          const next = pending.get(artifacts);
          if (next?.ready()) await reload(id, next);
        });
        queues.set(artifacts, queue);
      }
      void queue();
    },
  };
}
