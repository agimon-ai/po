import type { PoHubChannel, PoHubChannelSource, PoHubSessionScope } from '@agimon-ai/po-core/hubChannel';
import { Cause, Effect } from 'effect';
/**
 * The '# diff' data channel: this session's change against its base, and the
 * manual sync commands the review tab sends back through it.
 *
 * DESIGN PATTERNS:
 * - Apart from the worktrees channel. Worktrees are repository management;
 *   this is the session's own code change.
 * - Push, not poll. The session's server plugin publishes a "changed" event
 *   after every tool call that can write and every settled turn; a recount
 *   waits for a quiet moment, so a burst of tool calls costs one, and runs one
 *   in flight plus one rerun.
 * - One sync command per session. A rebase and a push must never overlap.
 * - Auth is read fresh for each command from the session's workspace, and goes
 *   only into that command's git child.
 *
 * AVOID:
 * - Echoing git output. Failures go through classifyGitFailure, which matches
 *   stderr and drops it, because a remote URL in it can carry a token.
 */

import { PoGitExpectedError, type PoGitErrorCode } from '../../../../dataTypes/gitErrors';
import { createBranchDiff } from '../../../../services/branchDiff';
import type { BranchDiff } from '../../../../services/branchDiff/type';
import { createGitAuthStore } from '../../../../services/gitAuth';
import type { GitAuthStore } from '../../../../services/gitAuth/type';
import { runGitProgram, type GitInvocation } from '../../../../services/gitEffect';
import { createGitFs, type GitHostCapabilities } from '../../../../services/gitHostCapabilities';
import { createGitSync } from '../../../../services/gitSync';
import type { GitSync, GitSyncOutcome } from '../../../../services/gitSync/type';
import type { GitTelemetry } from '../../../../services/gitTelemetry';
import { registryFile } from '../../../../services/paths';
import { GIT_SESSION_CHANGED_EVENT, isSessionChangedEvent } from '../../../../services/worktreeEvents';
import { createWorktreeRegistry } from '../../../../services/worktreeRegistry';
import {
  GIT_CHANGES_TYPE,
  type GitChangesCommand,
  type GitChangesPayload,
  type GitChangesView,
  type GitSyncErrorTarget,
} from '../../../../types/gitReview';
import type { WorktreeRecord } from '../../../../types/worktreeRegistry';

interface SessionState {
  changes: GitChangesView | undefined;
  pending: string | undefined;
  error: string | undefined;
  errorTarget: GitSyncErrorTarget | undefined;
}

interface SharedRecount {
  readonly key: string;
  readonly seq: number;
  readonly controller: AbortController;
  readonly waiters: Set<string>;
  readonly rerun: Set<string>;
}

async function canonicalPath(target: string, host?: Pick<GitHostCapabilities, 'fs' | 'path'>): Promise<string> {
  if (!host) return target;
  const resolved = host.path.resolve(target);
  try {
    return await createGitFs(host.fs).realpath(resolved);
  } catch {
    return resolved;
  }
}

/** What the channel needs from its surroundings, injected so tests stay off this machine's home. */
export interface GitChangesChannelOptions {
  t?: (
    scope: PoHubSessionScope,
    key: string,
    fallback: string,
    vars?: Readonly<Record<string, string | number>>,
  ) => string;
  homeDir?: string;
  /** Host-admitted environment, read for PO_HOME. */
  environment?: Readonly<Record<string, string | undefined>>;
  diff?: BranchDiff;
  sync?: GitSync;
  invocation?: GitInvocation;
  scopedCommands?: boolean;
  auth?: GitAuthStore;
  /** Quiet time after a reported change before the recount. */
  refreshDelayMs?: number;
  /** Records each pull, push and rebase by name and error code, for Logsink. */
  telemetry?: GitTelemetry;
  host?: GitHostCapabilities;
}

/** Each recount spawns several git processes and walks the worktree for untracked files. */
const REFRESH_DELAY_MS = 1500;

function payloadOf(state: SessionState): GitChangesPayload {
  return {
    ...(state.changes === undefined ? {} : { changes: state.changes }),
    ...(state.pending === undefined ? {} : { pending: state.pending }),
    ...(state.error === undefined ? {} : { error: state.error }),
    ...(state.errorTarget === undefined ? {} : { errorTarget: state.errorTarget }),
  };
}

/** A command the page sent, or undefined when the frame was not one. */
export function parseChangesCommand(payload: unknown): GitChangesCommand | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = payload as Record<string, unknown>;
  if (value.action === 'pull' || value.action === 'rebase' || value.action === 'abort-rebase')
    return { action: value.action };
  if (value.action === 'push') return value.force === true ? { action: 'push', force: true } : { action: 'push' };
  return undefined;
}

const PENDING: Readonly<Record<GitChangesCommand['action'], string>> = {
  pull: 'pulling…',
  push: 'pushing…',
  rebase: 'rebasing…',
  'abort-rebase': 'aborting the rebase…',
};

/**
 * The error target a failure maps to: a rejected plain push asks for a confirmed lease force, and an
 * auth or dirty-tree refusal names its code so the bar can offer the matching recovery.
 */
function errorTargetFor(command: GitChangesCommand, error: unknown): GitSyncErrorTarget {
  const code =
    error instanceof PoGitExpectedError && (error.code === 'auth_failed' || error.code === 'worktree_dirty')
      ? { code: error.code }
      : {};
  if (command.action !== 'push') return { action: command.action, ...code };
  const needsForce = error instanceof PoGitExpectedError && error.code === 'push_needs_force' && command.force !== true;
  return needsForce ? { action: 'push', forceRequired: true } : { action: 'push', ...code };
}

function failureText(error: unknown): string {
  // The expected error's message carries its own `[code]` prefix and recovery
  // line; the page shows the human part.
  if (error instanceof PoGitExpectedError)
    return error.message.replace(/^\[[a-z_]+\] /u, '').replace('\nRecovery: ', ' ');
  return 'The git command failed.';
}

export function createGitChangesChannel(options: GitChangesChannelOptions = {}): PoHubChannel {
  let receiveCommand: ((scope: PoHubSessionScope, payload: unknown) => void) | undefined;

  return {
    frameType: GIT_CHANGES_TYPE,
    start(host) {
      const homeDir = options.homeDir ?? options.environment?.HOME;
      const diff = options.diff ?? createBranchDiff(options.environment, options.invocation, undefined, options.host);
      const sync =
        options.sync ??
        createGitSync({
          invocation: options.invocation,
          homeDir: homeDir ?? '',
          baseEnv: options.environment ?? {},
          host: options.host,
        });
      const auth = options.auth ?? createGitAuthStore(homeDir, options.environment, options.host);
      const latest = new Map<string, SessionState>();
      const subscriptions = new Map<string, () => void>();
      const scopes = new Map<string, PoHubSessionScope>();
      const generations = new Map<string, AbortController>();
      const sharedInFlight = new Map<string, SharedRecount>();
      const sessionEntries = new Map<string, SharedRecount>();
      const sessionPreparing = new Set<string>();
      const sessionRerunSeq = new Map<string, number>();
      const registryReads = new Map<string, Promise<readonly WorktreeRecord[]>>();
      const busy = new Set<string>();
      const delayed = new Map<string, AbortController>();
      const refreshDelayMs = options.refreshDelayMs ?? REFRESH_DELAY_MS;
      let eventSeq = 0;

      /** Coalesces concurrent registry reads for the same file without caching stale data. */
      const readRegistry = (filePath: string): Promise<readonly WorktreeRecord[]> => {
        const pending = registryReads.get(filePath);
        if (pending !== undefined) return pending;
        const read = createWorktreeRegistry(filePath, { host: options.host })
          .list()
          .finally(() => {
            if (registryReads.get(filePath) === read) registryReads.delete(filePath);
          });
        registryReads.set(filePath, read);
        return read;
      };

      /** The base the session's own worktree was created from, when it has one. */
      const recordedBaseRefFor = async (scope: PoHubSessionScope): Promise<string | undefined> => {
        try {
          const filePath = await registryFile(scope.cwd, homeDir, options.environment, options.host);
          return (await readRegistry(filePath)).find((record) => record.sessionId === scope.sessionId)?.baseRef;
        } catch {
          host.onNotice('Git could not read the worktree registry. Continuing without a recorded base ref.');
          return undefined;
        }
      };

      const recountKeyFor = async (scope: PoHubSessionScope, recordedBaseRef: string | undefined): Promise<string> => {
        const workspaceRoot = scope.sessionContext?.workspaceRoot ?? scope.cwd;
        const [worktree, workspace] = await Promise.all([
          canonicalPath(scope.cwd, options.host),
          canonicalPath(workspaceRoot, options.host),
        ]);
        return JSON.stringify([
          worktree,
          recordedBaseRef ?? null,
          workspace,
          scope.sessionContext?.workspaceId ?? null,
          homeDir ?? null,
        ]);
      };

      const detachWaiter = (sessionId: string): void => {
        sessionPreparing.delete(sessionId);
        sessionRerunSeq.delete(sessionId);
        const entry = sessionEntries.get(sessionId);
        if (entry === undefined) return;
        sessionEntries.delete(sessionId);
        entry.waiters.delete(sessionId);
        entry.rerun.delete(sessionId);
        if (entry.waiters.size > 0) return;
        if (sharedInFlight.get(entry.key) === entry) sharedInFlight.delete(entry.key);
        entry.controller.abort();
      };

      /** Republishes a session, skipping a frame that would say nothing new. */
      const publish = (sessionId: string, next: SessionState): void => {
        const previous = latest.get(sessionId);
        latest.set(sessionId, next);
        if (previous !== undefined && JSON.stringify(payloadOf(previous)) === JSON.stringify(payloadOf(next))) return;
        host.publish(sessionId, payloadOf(next));
      };

      const update = (sessionId: string, patch: Partial<SessionState>): void => {
        const previous = latest.get(sessionId) ?? {
          changes: undefined,
          pending: undefined,
          error: undefined,
          errorTarget: undefined,
        };
        publish(sessionId, { ...previous, ...patch });
      };

      /**
       * Recounts one session, sharing identical in-flight reads by canonical worktree,
       * recorded base ref, and workspace context. A change newer than the in-flight
       * run schedules exactly one coalesced rerun for all remaining waiters.
       */
      const refresh = (sessionId: string, requestedSeq = 0): void => {
        const scope = scopes.get(sessionId);
        const generation = generations.get(sessionId);
        const viewer = subscriptions.get(sessionId);
        if (!viewer || scope === undefined || generation === undefined || generation.signal.aborted) return;

        const existing = sessionEntries.get(sessionId);
        if (existing !== undefined) {
          if (requestedSeq > existing.seq) existing.rerun.add(sessionId);
          return;
        }
        if (sessionPreparing.has(sessionId)) {
          const previousSeq = sessionRerunSeq.get(sessionId) ?? 0;
          if (requestedSeq > previousSeq) sessionRerunSeq.set(sessionId, requestedSeq);
          return;
        }

        const signal = generation.signal;
        sessionPreparing.add(sessionId);
        void (async () => {
          const recordedBaseRef = await recordedBaseRefFor(scope);
          const key = await recountKeyFor(scope, recordedBaseRef);
          if (signal.aborted || subscriptions.get(sessionId) !== viewer) return;
          sessionPreparing.delete(sessionId);
          const pendingSeq = Math.max(requestedSeq, sessionRerunSeq.get(sessionId) ?? 0);
          sessionRerunSeq.delete(sessionId);

          const shared = sharedInFlight.get(key);
          if (shared !== undefined) {
            shared.waiters.add(sessionId);
            sessionEntries.set(sessionId, shared);
            if (pendingSeq > shared.seq) shared.rerun.add(sessionId);
            return;
          }

          const controller = new AbortController();
          const entry: SharedRecount = {
            key,
            seq: ++eventSeq,
            controller,
            waiters: new Set([sessionId]),
            rerun: new Set(),
          };
          sharedInFlight.set(key, entry);
          sessionEntries.set(sessionId, entry);

          const recount = Effect.tryPromise({
            try: () => diff.review(scope.cwd, { recordedBaseRef, signal: controller.signal }),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          void runGitProgram(recount, options.invocation, controller.signal)
            .then((review) => {
              if (controller.signal.aborted) return;
              for (const waiterId of entry.waiters) {
                if (!generations.get(waiterId)?.signal.aborted) update(waiterId, { changes: review?.changes });
              }
            })
            .catch((error: unknown) => {
              if (controller.signal.aborted) return;
              const name = error instanceof Error ? error.name : 'unknown';
              for (const waiterId of entry.waiters) {
                if (!generations.get(waiterId)?.signal.aborted) {
                  host.onNotice('git diff refresh failed for ' + waiterId + ' (' + name + ')');
                }
              }
            })
            .finally(() => {
              if (sharedInFlight.get(key) === entry) sharedInFlight.delete(key);
              const waiters = [...entry.waiters];
              const shouldRerun = entry.rerun.size > 0;
              for (const waiterId of waiters) {
                if (sessionEntries.get(waiterId) === entry) sessionEntries.delete(waiterId);
              }
              if (controller.signal.aborted || !shouldRerun) return;
              for (const waiterId of waiters) {
                if (scopes.has(waiterId) && !generations.get(waiterId)?.signal.aborted) refresh(waiterId, 0);
              }
            });
        })().catch(() => {
          if (signal.aborted || subscriptions.get(sessionId) !== viewer) return;
          sessionPreparing.delete(sessionId);
          sessionRerunSeq.delete(sessionId);
          if (!signal.aborted && generations.get(sessionId)?.signal === signal) {
            host.onNotice('git diff refresh failed for ' + sessionId + ' (unexpected)');
          }
        });
      };

      const refreshSoon = (sessionId: string) => {
        const changeSeq = ++eventSeq;
        delayed.get(sessionId)?.abort();
        const delay = new AbortController();
        delayed.set(sessionId, delay);
        void runGitProgram(Effect.sleep(refreshDelayMs), options.invocation, delay.signal)
          .then(() => {
            if (!delay.signal.aborted) refresh(sessionId, changeSeq);
          })
          .catch(() => {
            if (!delay.signal.aborted) host.onNotice('Git refresh unavailable.');
          })
          .finally(() => {
            if (delayed.get(sessionId) === delay) delayed.delete(sessionId);
          });
      };

      const run = async (
        scope: PoHubSessionScope,
        command: GitChangesCommand,
        signal: AbortSignal,
      ): Promise<GitSyncOutcome> => {
        if (options.scopedCommands) {
          const response = await host.requestSessionApi(scope, {
            basePath: 'git',
            path: '/sync',
            signal,
            method: 'POST',
            body: JSON.stringify(command),
          });
          const result = (await response.json()) as GitSyncOutcome & {
            code?: PoGitErrorCode;
            error?: string;
          };
          if (!response.ok)
            throw new PoGitExpectedError({
              code: result.code ?? 'git_failed',
              detail: result.error ?? 'The git command failed.',
              retryable: false,
              recovery: 'Inspect the checkout before retrying.',
            });
          return result;
        }
        const workspaceRoot = scope.sessionContext?.workspaceRoot ?? scope.cwd;
        const base = await recordedBaseRefFor(scope);
        const context = {
          cwd: scope.cwd,
          signal,
          ...(options.t
            ? {
                t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
                  options.t!(scope, key, fallback, vars),
              }
            : {}),
          auth: await auth.read(workspaceRoot),
          ...(base === undefined ? {} : { recordedBaseRef: base }),
        };
        const sessionSync = sync;
        if (command.action === 'pull') return sessionSync.pull(context);
        if (command.action === 'push') return sessionSync.push(context, command.force === true);
        if (command.action === 'rebase') return sessionSync.rebase(context);
        return sessionSync.abortRebase(context);
      };

      const source: PoHubChannelSource = {
        payloadFor(scope) {
          const state = latest.get(scope.sessionId);
          return state === undefined ? undefined : payloadOf(state);
        },
        sessionAdded(scope) {
          source.sessionRemoved?.(scope.sessionId);
          generations.set(scope.sessionId, new AbortController());
          scopes.set(scope.sessionId, scope);
        },
        viewerChanged(scope, active) {
          const id = scope.sessionId;
          if (!active) {
            subscriptions.get(id)?.();
            subscriptions.delete(id);
            detachWaiter(id);
            delayed.get(id)?.abort();
            delayed.delete(id);
            return;
          }
          if (!scopes.has(id) || subscriptions.has(id)) return;
          const unsubscribe = host.directEvents.subscribe(GIT_SESSION_CHANGED_EVENT, scope.sessionId, (payload) => {
            if (isSessionChangedEvent(payload)) refreshSoon(scope.sessionId);
          });
          // A fresh identity also fences registry reads from an earlier view. Sync commands outlive the view.
          subscriptions.set(id, () => unsubscribe());
          refresh(id);
        },
        sessionRemoved(sessionId) {
          subscriptions.get(sessionId)?.();
          generations.get(sessionId)?.abort();
          generations.delete(sessionId);
          detachWaiter(sessionId);
          delayed.get(sessionId)?.abort();
          delayed.delete(sessionId);
          subscriptions.delete(sessionId);
          scopes.delete(sessionId);
          latest.delete(sessionId);
          busy.delete(sessionId);
        },
        close() {
          for (const id of generations.keys()) source.sessionRemoved?.(id);
        },
      };

      receiveCommand = (scope, payload) => {
        const command = parseChangesCommand(payload);
        if (command === undefined || !scopes.has(scope.sessionId)) return;
        if (busy.has(scope.sessionId)) return;
        const signal = generations.get(scope.sessionId)!.signal;
        busy.add(scope.sessionId);
        update(scope.sessionId, { pending: PENDING[command.action], error: undefined, errorTarget: undefined });
        void (
          options.telemetry?.track(command.action, () => run(scope, command, signal)) ?? run(scope, command, signal)
        )
          .then(() => {
            if (!signal.aborted) update(scope.sessionId, { pending: undefined });
          })
          .catch((error: unknown) => {
            if (signal.aborted) return;
            host.onNotice(
              `git ${command.action} failed for ${scope.sessionId} (${error instanceof PoGitExpectedError ? error.code : 'unexpected'})`,
            );
            update(scope.sessionId, {
              pending: undefined,
              error: failureText(error),
              errorTarget: errorTargetFor(command, error),
            });
          })
          .finally(() => {
            if (signal.aborted) return;
            busy.delete(scope.sessionId);
            // A paused rebase, a moved upstream and new commits all show in the recount.
            refresh(scope.sessionId, ++eventSeq);
          });
      };

      return source;
    },
    receive(scope, payload) {
      receiveCommand?.(scope, payload);
    },
  };
}

export default createGitChangesChannel;
