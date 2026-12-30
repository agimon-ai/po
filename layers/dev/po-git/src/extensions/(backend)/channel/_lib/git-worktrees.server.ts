/**
 * The worktrees data channel, and the commands the dock sends back through it.
 *
 * The registry is durable state only. Live lifecycle changes arrive through the
 * hub-owned direct event bus, so this channel never polls or claims files.
 */
import type {
  PoHubChannel,
  PoHubChannelSource,
  PoHubSessionScope,
  PoHubSessionService,
} from '@agimon-ai/po-core/hubChannel';
import { Cause, Effect } from 'effect';

import { PoGitExpectedError, HubUnavailableError, type PoGitErrorCode } from '../../../../dataTypes/gitErrors';
import { createWorktreeGit } from '../../../../services/gitCli';
import { runGitProgram, type GitInvocation } from '../../../../services/gitEffect';
import type { GitHostCapabilities } from '../../../../services/gitHostCapabilities';
import type { GitTelemetry } from '../../../../services/gitTelemetry';
import { registryFile } from '../../../../services/paths';
import { GIT_WORKTREE_LIFECYCLE_EVENT, isWorktreeLifecycleEvent } from '../../../../services/worktreeEvents';
import { createWorktreeOperations, type WorktreeOperations } from '../../../../services/worktreeOperations';
import { createWorktreeRegistry } from '../../../../services/worktreeRegistry';
import {
  GIT_WORKTREES_TYPE,
  type GitWorktreesCommand,
  type WorktreeErrorTarget,
  type WorktreeView,
} from '../../../../types/webWorktrees';

interface SessionState {
  worktrees: WorktreeView[];
  pending: string | undefined;
  error: string | undefined;
  errorTarget: WorktreeErrorTarget | undefined;
  /** Why the registry could not be read; kept apart so a later command result does not hide it. */
  readError?: string | undefined;
}

function payloadOf(state: SessionState): Record<string, unknown> {
  return {
    worktrees: state.worktrees,
    ...(state.pending === undefined ? {} : { pending: state.pending }),
    ...(state.error === undefined && state.readError === undefined ? {} : { error: state.error ?? state.readError }),
    ...(state.errorTarget === undefined ? {} : { errorTarget: state.errorTarget }),
  };
}

/** What the channel needs from its surroundings, injected so tests stay off this machine. */
export interface WorktreesChannelOptions {
  operations?: WorktreeOperations;
  invocation?: GitInvocation;
  scopedCommands?: boolean;
  homeDir?: string;
  /** Host-admitted environment, read for PO_HOME. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Records each create and close by name and error code, for Logsink. */
  telemetry?: GitTelemetry;
  host?: GitHostCapabilities;
}

interface ViewDeps {
  homeDir: string | undefined;
  environment: Readonly<Record<string, string | undefined>> | undefined;
  sessionService: PoHubSessionService;
  host?: GitHostCapabilities;
}

/**
 * Worktrees visible to this session, using the hub's live session table for ownership.
 * Outside a repository the registry file does not exist and reads as empty; any other
 * failure throws, so the panel shows it instead of a false "No worktrees yet".
 */
async function viewsFor(scope: PoHubSessionScope, deps: ViewDeps): Promise<WorktreeView[]> {
  return (
    await createWorktreeRegistry(await registryFile(scope.cwd, deps.homeDir, deps.environment, deps.host), {
      host: deps.host,
    }).list()
  ).flatMap((record) => {
    // A worktree opened on its own from the new-session dialog belongs to the session
    // inside it; sibling sessions in the repository never see it.
    if (record.parentSessionId === undefined && record.sessionId !== scope.sessionId) return [];
    const owned = record.parentSessionId === undefined || record.parentSessionId === scope.sessionId;
    const unowned = !owned && !deps.sessionService.isLive(record.parentSessionId!);
    if (!owned && !unowned) return [];
    return [
      {
        id: record.id,
        branch: record.branch,
        path: record.path,
        sessionId: record.status === 'orphaned' ? null : record.sessionId,
        orphaned: record.status === 'orphaned',
        unowned,
      },
    ];
  });
}

function sameList(left: readonly WorktreeView[], right: readonly WorktreeView[]): boolean {
  if (left.length !== right.length) return false;
  return left.every((entry, index) => {
    const other = right[index];
    return (
      other !== undefined &&
      entry.id === other.id &&
      entry.branch === other.branch &&
      entry.sessionId === other.sessionId &&
      entry.orphaned === other.orphaned &&
      entry.unowned === other.unowned
    );
  });
}

function errorTargetFor(command: GitWorktreesCommand, error: unknown): WorktreeErrorTarget {
  if (command.action === 'close') return { action: 'close', id: command.id };
  const riftMissing = error instanceof PoGitExpectedError && error.code === 'rift_missing';
  return riftMissing ? { action: 'create', riftMissing: true } : { action: 'create' };
}

/** A command the page sent, or undefined when the frame was not one. */
function parseCommand(payload: unknown): GitWorktreesCommand | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const value = payload as Record<string, unknown>;
  if (value.action === 'create') {
    if (typeof value.branch !== 'string' || value.branch.trim() === '') return undefined;
    if (
      value.reservationId !== undefined &&
      (typeof value.reservationId !== 'string' || !/^[A-Za-z0-9_-]+$/u.test(value.reservationId))
    )
      return undefined;
    if (
      value.sparseProfile !== undefined &&
      (typeof value.sparseProfile !== 'string' || value.sparseProfile.trim() === '')
    )
      return undefined;
    return {
      ...(typeof value.sparseProfile === 'string' ? { sparseProfile: value.sparseProfile } : {}),
      action: 'create',
      branch: value.branch.trim(),
      ...(typeof value.baseRef === 'string' && value.baseRef.trim() !== '' ? { baseRef: value.baseRef.trim() } : {}),
      ...(typeof value.reservationId === 'string' ? { reservationId: value.reservationId } : {}),
    };
  }
  if (value.action === 'close') {
    if (typeof value.id !== 'string' || value.id === '') return undefined;
    return { action: 'close', id: value.id, ...(value.force === true ? { force: true } : {}) };
  }
  return undefined;
}

/**
 * What the reader is told when a command fails.
 *
 * An expected failure explains itself, minus the `[code]` tag and recovery line
 * written for the agent's tool result. A dirty close is said in the person's
 * terms, because its message tells the agent to pass `force`. Anything else is
 * summarised, never echoed: a git error can carry a remote URL with a token in it.
 */
function failureText(error: unknown): string {
  if (!(error instanceof PoGitExpectedError)) return 'The worktree operation failed.';
  if (error.code === 'worktree_dirty') return 'The worktree has uncommitted changes.';
  return error.message.replace(/^\[[a-z_]+\] /u, '').split('\nRecovery:')[0] ?? error.message;
}

/** Starts one direct-event subscription per managed session. */
export function createWorktreesChannel(options: WorktreesChannelOptions = {}): PoHubChannel {
  // Assigned by start, because receive is reachable only while the channel is
  // running and the command needs the state the direct event subscriptions keep.
  let receiveCommand: ((scope: PoHubSessionScope, payload: unknown) => void) | undefined;

  return {
    frameType: GIT_WORKTREES_TYPE,
    start(host) {
      const sessionService = host.sessionService;
      if (sessionService === undefined) {
        throw new HubUnavailableError({
          message: 'The cockpit session service is unavailable. Start the cockpit and try again.',
        });
      }
      const worktrees =
        options.operations ??
        createWorktreeOperations({
          invocation: options.invocation,
          telemetry: options.telemetry,
          git: createWorktreeGit(options.environment, options.invocation, undefined, options.host),
          host: options.host,
          sessionService,
          ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
          ...(options.environment === undefined ? {} : { environment: options.environment }),
        });
      /** Announces a successful mutation to this session's lifecycle subscribers. */
      const publishLifecycle = (scope: PoHubSessionScope, repositoryRoot: string): void => {
        host.directEvents.publish(GIT_WORKTREE_LIFECYCLE_EVENT, scope.sessionId, {
          version: 1,
          repositoryRoot,
        });
      };
      const unregisterWorktreeProvisioner = sessionService.registerReservedWorktreeProvisioner?.(
        async ({ reservationId, parentSessionId, signal }) => {
          const parent = host.sessions().find((scope) => scope.sessionId === parentSessionId);
          if (parent === undefined) throw new Error('The conversation parent session is unavailable.');
          const branch = `po/conversation-${reservationId.slice(0, 12)}`;
          if (options.scopedCommands) {
            const response = await host.requestSessionApi(parent, {
              basePath: 'git',
              path: '/session-worktrees',
              method: 'POST',
              body: JSON.stringify({ action: 'create', branch, reservationId }),
              ...(signal ? { signal } : {}),
            });
            if (!response.ok) throw new Error('The conversation worktree could not be created.');
            const created = (await response.json()) as { worktree?: { repositoryRoot: string } };
            if (created.worktree) publishLifecycle(parent, created.worktree.repositoryRoot);
            const reservations = sessionService.reservations;
            if (!reservations) throw new Error('Conversation reservations are unavailable.');
            return reservations.complete(reservationId, parentSessionId);
          }
          const record = await worktrees.spawn(
            { cwd: parent.cwd, sessionId: parent.sessionId },
            { branch, name: `conversation ${reservationId.slice(0, 8)}`, reservationId },
            { signal },
          );
          const reservations = sessionService.reservations;
          if (reservations === undefined) throw new Error('Conversation reservations are unavailable.');
          const session = await reservations.complete(reservationId, parentSessionId);
          publishLifecycle(parent, record.repositoryRoot);
          return session;
        },
      );
      const views: ViewDeps = {
        homeDir: options.homeDir,
        environment: options.environment,
        sessionService,
        host: options.host,
      };
      const latest = new Map<string, SessionState>();
      const subscriptions = new Map<string, () => void>();
      const busy = new Set<string>();
      const generations = new Map<string, AbortController>();

      /** Republishes a session, skipping a frame that would say nothing new. */
      const publish = async (scope: PoHubSessionScope, force: boolean): Promise<void> => {
        const generation = generations.get(scope.sessionId);
        let worktreeViews: WorktreeView[] | undefined;
        let readError: string | undefined;
        try {
          worktreeViews = await viewsFor(scope, views);
        } catch (error) {
          readError = `Worktrees could not be read: ${failureText(error)}`;
        }
        if (generation === undefined || generations.get(scope.sessionId) !== generation) return;
        const previous = latest.get(scope.sessionId);
        const next: SessionState = {
          worktrees: worktreeViews ?? previous?.worktrees ?? [],
          pending: previous?.pending,
          error: previous?.error,
          errorTarget: previous?.errorTarget,
          readError,
        };
        if (
          !force &&
          previous !== undefined &&
          sameList(previous.worktrees, next.worktrees) &&
          previous.pending === next.pending &&
          previous.error === next.error &&
          previous.errorTarget === next.errorTarget &&
          previous.readError === next.readError
        ) {
          return;
        }
        latest.set(scope.sessionId, next);
        host.publish(scope.sessionId, payloadOf(next));
      };

      const mark = (
        scope: PoHubSessionScope,
        pending: string | undefined,
        error: string | undefined,
        errorTarget: WorktreeErrorTarget | undefined,
      ): void => {
        const previous = latest.get(scope.sessionId);
        latest.set(scope.sessionId, {
          worktrees: previous?.worktrees ?? [],
          pending,
          error,
          errorTarget,
          readError: previous?.readError,
        });
        void publish(scope, true);
      };

      const run = async (
        scope: PoHubSessionScope,
        command: GitWorktreesCommand,
        generation: AbortController,
      ): Promise<void> => {
        const context = { cwd: scope.cwd, sessionId: scope.sessionId };
        const markCurrent = (
          pending: string | undefined,
          error: string | undefined,
          errorTarget: WorktreeErrorTarget | undefined,
        ): void => {
          if (generations.get(scope.sessionId) !== generation) return;
          mark(scope, pending, error, errorTarget);
        };
        if (options.scopedCommands) {
          markCurrent(
            command.action === 'create' ? `creating ${command.branch}…` : `closing ${command.id}…`,
            undefined,
            undefined,
          );
          const response = await host.requestSessionApi(scope, {
            basePath: 'git',
            path: '/session-worktrees',
            signal: generation.signal,
            method: 'POST',
            body: JSON.stringify(command),
          });
          const result = (await response.json()) as {
            worktree?: { repositoryRoot: string };
            error?: string;
            code?: PoGitErrorCode;
          };
          if (!response.ok)
            throw new PoGitExpectedError({
              code: result.code ?? 'git_failed',
              detail: result.error ?? 'The worktree operation failed.',
              retryable: false,
              recovery: 'Inspect the worktree before retrying.',
            });
          if (result.worktree) publishLifecycle(scope, result.worktree.repositoryRoot);
          return;
        }
        if (command.action === 'create') {
          markCurrent(`creating ${command.branch}…`, undefined, undefined);
          const record = await worktrees.spawn(
            context,
            {
              branch: command.branch,
              ...(command.sparseProfile === undefined ? {} : { sparseProfile: command.sparseProfile }),
              ...(command.baseRef === undefined ? {} : { baseRef: command.baseRef }),
              ...(command.reservationId === undefined ? {} : { reservationId: command.reservationId }),
            },
            // Each phase replaces the label, so the panel says what is
            // happening instead of holding one line for the whole wait.
            { onProgress: (label) => markCurrent(label, undefined, undefined) },
          );
          if (generations.get(scope.sessionId) !== generation) return;
          publishLifecycle(scope, record.repositoryRoot);
          return;
        }
        markCurrent(`closing ${command.id}…`, undefined, undefined);
        const record = await worktrees.close(context, command.id, command.force ?? false);
        if (generations.get(scope.sessionId) !== generation) return;
        publishLifecycle(scope, record.repositoryRoot);
      };

      const source: PoHubChannelSource = {
        payloadFor(scope) {
          const state = latest.get(scope.sessionId);
          return state === undefined ? undefined : payloadOf(state);
        },
        sessionAdded(scope) {
          source.sessionRemoved?.(scope.sessionId);
          const generation = new AbortController();
          generations.set(scope.sessionId, generation);
          void publish(scope, false);
          const unsubscribe = host.directEvents.subscribe(
            GIT_WORKTREE_LIFECYCLE_EVENT,
            scope.sessionId,
            async (payload) => {
              if (!isWorktreeLifecycleEvent(payload)) return;
              let sameRepository: boolean;
              try {
                const [current, changed] = await runGitProgram(
                  Effect.forEach(
                    [scope.cwd, payload.repositoryRoot],
                    (root) =>
                      Effect.tryPromise({
                        try: () => registryFile(root, options.homeDir, options.environment, options.host),
                        catch: (cause) => new Cause.UnknownError(cause),
                      }),
                    { concurrency: 2 },
                  ),
                  options.invocation,
                  generation.signal,
                );
                sameRepository = current === changed;
              } catch (error) {
                if (generation.signal.aborted) return;
                if (options.telemetry) options.telemetry.failed('worktree_resolve_registry', error);
                else host.onNotice(`Worktree registry lookup failed for ${scope.sessionId} (${failureText(error)})`);
                return;
              }
              if (!generation.signal.aborted && sameRepository) await publish(scope, false);
            },
          );
          subscriptions.set(scope.sessionId, unsubscribe);
        },
        sessionRemoved(sessionId) {
          generations.get(sessionId)?.abort();
          generations.delete(sessionId);
          subscriptions.get(sessionId)?.();
          subscriptions.delete(sessionId);
          latest.delete(sessionId);
          busy.delete(sessionId);
        },
        close() {
          unregisterWorktreeProvisioner?.();
          for (const id of generations.keys()) source.sessionRemoved?.(id);
          subscriptions.clear();
          latest.clear();
          busy.clear();
          generations.clear();
        },
      };
      receiveCommand = (scope, payload) => {
        const command = parseCommand(payload);
        if (command === undefined) return;
        // One operation per session. A create runs for minutes, and a second
        // click must not start a second worktree behind the first.
        if (busy.has(scope.sessionId)) return;
        const generation = generations.get(scope.sessionId);
        if (generation === undefined) return;
        busy.add(scope.sessionId);
        void (
          options.telemetry?.track(command.action, () => run(scope, command, generation)) ??
          run(scope, command, generation)
        )
          .then(() => {
            if (generations.get(scope.sessionId) !== generation) return;
            mark(scope, undefined, undefined, undefined);
          })
          .catch((error: unknown) => {
            if (generations.get(scope.sessionId) !== generation) return;
            host.onNotice(`worktree command failed for ${scope.sessionId} (${failureText(error)})`);
            mark(scope, undefined, failureText(error), errorTargetFor(command, error));
          })
          .finally(() => {
            if (generations.get(scope.sessionId) === generation) busy.delete(scope.sessionId);
          });
      };

      return source;
    },
    receive(scope, payload) {
      receiveCommand?.(scope, payload);
    },
  };
}

export default createWorktreesChannel;
