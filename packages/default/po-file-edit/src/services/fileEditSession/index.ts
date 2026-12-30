import {
  type PoHeadlessExecutionContext,
  type PoHeadlessActivity,
  type PoHeadlessHook,
  type PoHeadlessHostService,
} from '@agimon-ai/po-core/headless';
import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { BACKGROUND_CONTEXT, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import { type PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import type { AuditTrailService, PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { SUBAGENT_CHILD_ENV } from '@agimon-ai/po-session/childProcess';
import { type Context, Effect, Logger, type Path } from 'effect';

import { EditTracker } from '../../services/editTracker';
import { createPoIgnoreMatcher } from '../../services/poIgnore';
import type { PoFileEditChanges } from '../../types/editTracker';
import type { FileEditStorage } from '../../types/fileEditStorage';
import { filesChannelType, filesStatusKey } from '../../types/webFiles';
import { timelineWarning } from '../fileEditIo';
import { createFileEditsPoApi } from '../fileEditsApi';

const PO_IGNORE_FILE = '.poignore';

async function loadIgnoreMatcher(
  path: Path.Path,
  cwd: string,
  fs: FileSystem,
  onFailure: (error: unknown) => Promise<void>,
): Promise<((filePath: string) => boolean) | undefined> {
  try {
    const content = await readTextIfExists(fs, path.join(cwd, PO_IGNORE_FILE), BACKGROUND_CONTEXT);
    if (content === undefined) return undefined;
    const matcher = createPoIgnoreMatcher(content);
    return matcher === undefined ? undefined : (filePath: string) => matcher(path.relative(cwd, filePath));
  } catch (error) {
    await onFailure(error);
    // An unreadable ignore file must not block tracking; every path stays tracked.
    return undefined;
  }
}

/** Export only fixed categories from structured tool details, never displayed output. */
function failureAttributes(result: unknown): Record<string, string | number> {
  if (!result || typeof result !== 'object' || !('details' in result)) return {};
  const details = result.details;
  if (!details || typeof details !== 'object') return {};
  const failure = 'failure' in details ? details.failure : undefined;
  const kind = failure && typeof failure === 'object' && 'kind' in failure ? failure.kind : undefined;
  return {
    ...(typeof kind === 'string' &&
    ['timeout', 'exit_code', 'not_found', 'permission', 'validation', 'aborted', 'unknown'].includes(kind)
      ? { 'failure.kind': kind }
      : {}),
    ...('exit_code' in details && typeof details.exit_code === 'number' && Number.isFinite(details.exit_code)
      ? { exit_code: details.exit_code }
      : {}),
  };
}

function stringValue(value: Readonly<Record<string, unknown>>, key: string): string | undefined {
  const candidate = value[key];
  return typeof candidate === 'string' && candidate.length > 0 ? candidate : undefined;
}

/** What the session's file-edit tracking reads from its host. */
export interface FileEditSessionContext {
  /** Absent for a session served without an agent (the review API alone). */
  readonly agent?: Pick<PoHeadlessHostService, 'context'>;
  readonly invocation?: Context.Service.Shape<typeof PoInvocation>;
  readonly host: Pick<PoServerHostService, 'context'>;
  /** Optional lazy audit trail resolver for committed mutations. */
  readonly audit?: () => AuditTrailService | undefined;
}

/** The session's file-edit surfaces; hooks, activities and changes exist only with an agent. */
export interface FileEditSession {
  readonly api: readonly PoApi[];
  readonly activities?: readonly PoHeadlessActivity[];
  readonly hooks?: readonly PoHeadlessHook[];
  readonly changes?: PoFileEditChanges;
  readonly onDispose: () => Promise<void>;
}

/** One delivery per change. A rejection may follow side effects, so never replay it. */
export function createChangeListeners(
  record: (event: string, level: 'Info' | 'Warn', attributes: Record<string, string | number>) => Promise<void>,
) {
  type Listener = Parameters<PoFileEditChanges['subscribe']>[0];
  const listeners = new Map<Listener, { failures: number }>();
  const subscribe = (listener: Listener) => {
    const state = listeners.get(listener) ?? { failures: 0 };
    listeners.set(listener, state);
    return () => {
      if (listeners.get(listener) === state) listeners.delete(listener);
    };
  };
  const notify = async (paths: readonly string[]) => {
    // Snapshot membership, isolate mutable inputs, and drain even if diagnostics fail.
    await Promise.allSettled(
      [...listeners].map(async ([listener, state]) => {
        if (listeners.get(listener) !== state) return;
        try {
          await listener([...paths]);
        } catch (error) {
          state.failures++;
          if (state.failures === 1) {
            await record('po_file_edit.subscriber_failed', 'Warn', {
              outcome: 'listener_skipped',
              failureKind: error instanceof Error ? 'exception' : 'non_error_rejection',
            });
          }
          return;
        }
        if (state.failures > 0) {
          const failures = state.failures;
          state.failures = 0;
          await record('po_file_edit.subscriber_recovered', 'Info', { failures });
        }
      }),
    );
  };
  return { subscribe, notify };
}

export function createFileEditSession(
  { agent, host, invocation, audit }: FileEditSessionContext,
  fs: FileSystem,
  storage: FileEditStorage,
): FileEditSession {
  const fileEditsApi = createFileEditsPoApi(storage, invocation, audit);
  if (!agent) return { api: [fileEditsApi], onDispose: () => Promise.resolve() };
  // Storage selection and deletion must share host ownership, never activity environment.
  const environment: Readonly<Record<string, string | undefined>> = Object.freeze({
    ...host.context.environment,
    HOME: host.context.homeDirectory ?? host.context.environment?.HOME,
  });
  const paths = storage.paths(environment);
  const timeline = storage.timeline(timelineWarning(invocation));
  const snapshots = storage.snapshots();
  const record = async (
    event: string,
    level: 'Debug' | 'Info' | 'Warn',
    attributes: Record<string, string | number | boolean> = {},
  ) => {
    await invocation?.runExit(
      Effect.logWithLevel(level)(event).pipe(
        Effect.updateService(
          Logger.CurrentLoggers,
          (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
        ),
        Effect.annotateLogs({
          ...attributes,
          'service.name': 'po-file-edit',
        }),
      ),
    );
  };
  const changeListeners = createChangeListeners(record);
  const editTracker = new EditTracker(storage.path, timeline, snapshots, storage.manifests(), {
    invocation,
    git: storage.git(),
    onCommitted: async (report) => {
      if (!report.verified) return;
      const service = audit?.();
      if (!service) return;
      await service.recordCommitted({
        resource: { kind: 'file', path: report.path },
        action: report.action,
        producer: `po-file-edit:${report.tool}`,
        ...(report.toolCallId ? { mutationKey: report.toolCallId } : {}),
        ...(report.revisionRef ? { revisionRef: report.revisionRef } : {}),
      });
    },
    onChanged: changeListeners.notify,
    // Scan failures are advisory; do not export the error or scanned paths.
    onScanFailed: () => void track(() => record('po_file_edit.scan_failed', 'Warn')),
  });
  if (host.context.directEvents === undefined)
    throw new Error('File-edit server plugin requires the session direct event bus.');
  const directEvents = host.context.directEvents;
  const toolStartedAt = new Map<string, number>();
  const pending = new Set<Promise<unknown>>();
  let closed = false;
  let disposal: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let starting: Promise<() => Promise<void>> | undefined;
  let initialized = false;
  // Admit work before disposal starts, then drain it before clearing its stores.
  const track = <T>(work: () => Promise<T>): Promise<T> => {
    const task = work();
    pending.add(task);
    // The caller awaits `task` and sees its failure; this branch only untracks it.
    const untrack = () => pending.delete(task);
    void task.then(untrack, untrack);
    return task;
  };
  let active:
    | {
        readonly context: PoHeadlessExecutionContext;
        readonly timelinePath: string;
        readonly snapshotsPath: string;
      }
    | undefined;
  let lastRuntime: NonNullable<typeof active> | undefined;
  /**
   * The channel carries the rows; the status decides whether the group exists.
   *
   * A cockpit drives this server plugin and never the Pi runtime, so without the status
   * the dock had the file list on the wire and no frame to draw it in. The empty
   * string is deliberate: the group declares `hideWhenEmpty`, so a session that
   * has edited nothing publishes a key with no content and stays hidden.
   */
  const publish = async (runtime: NonNullable<typeof active>): Promise<void> => {
    const items = await storage.sessionFiles(runtime.timelinePath, runtime.context.cwd, invocation);
    if (active !== runtime || closed || stopping) return;
    directEvents.publish(filesChannelType, runtime.context.sessionId, { items });
    runtime.context.client.setStatus(
      filesStatusKey,
      items.length === 0 ? '' : `${items.length} ${items.length === 1 ? 'file' : 'files'}`,
    );
  };
  const stopActivity = (): Promise<void> => {
    if (stopping) return stopping;
    const runtime = active;
    active = undefined;
    stopping = (async () => {
      while (pending.size > 0) await Promise.allSettled(pending);
      const startedRuntime = active;
      active = undefined;
      await editTracker.flush();
      editTracker.reset();
      toolStartedAt.clear();
      (runtime ?? startedRuntime)?.context.client.setStatus(filesStatusKey, undefined);
    })();
    return stopping;
  };
  const dispose = (): Promise<void> => {
    if (disposal) return disposal;
    closed = true;
    disposal = runCleanups(
      [
        stopActivity,
        // Where a released session is rebuilt from its history, closing is not its end, so the history stays.
        async () => {
          if (storage.clearOnClose && lastRuntime && !environment[SUBAGENT_CHILD_ENV]) await timeline.clear();
        },
        async () => {
          if (storage.clearOnClose && lastRuntime && !environment[SUBAGENT_CHILD_ENV]) await snapshots.clear();
        },
        async () => {
          if (lastRuntime) await record('po_file_edit.timeline_finished', 'Info', { outcome: 'closed' });
        },
      ],
      'File-edit session cleanup failed.',
    );
    return disposal;
  };
  const activity: PoHeadlessActivity = {
    name: 'file-edits',
    start: async (executionContext) => {
      if (closed) throw new Error('File-edit session is closed.');
      if (starting) return starting;
      if (active) return stopActivity;
      if (stopping) await stopping;
      if (closed) throw new Error('File-edit session is closed.');
      if (starting) return starting;
      stopping = undefined;
      starting = track(async () => {
        const sessionKey = paths.sessionKey(executionContext.sessionId);
        const timelinePath = await paths.timelinePath(executionContext.cwd, sessionKey);
        const snapshotsPath = await paths.snapshotsPath(executionContext.cwd, sessionKey);
        timeline.initialize(timelinePath);
        snapshots.initialize(snapshotsPath);
        const isIgnored = await loadIgnoreMatcher(storage.path, executionContext.cwd, fs, (error) =>
          record('po_file_edit.ignore_load_failed', 'Warn', {
            outcome: 'track_all',
            failureKind: error instanceof SyntaxError ? 'syntax' : 'read_or_match',
          }),
        );
        editTracker.reset({
          exclude: [timelinePath, `${timelinePath}.lock`, snapshotsPath],
          ...(isIgnored === undefined ? {} : { isIgnored }),
        });
        const runtime = { context: executionContext, timelinePath, snapshotsPath };
        active = runtime;
        lastRuntime = runtime;
        await publish(runtime);
        void track(async () => {
          try {
            await storage.sweepAbandoned?.(paths.stateDirectory(), timelinePath);
          } catch {
            // Leave abandoned state for a later sweep rather than blocking session startup.
            await record('po_file_edit.sweep_failed', 'Warn', { outcome: 'cleanup_deferred' });
          }
        });
        if (!initialized) {
          initialized = true;
          await track(() => record('po_file_edit.timeline_started', 'Info', { outcome: 'initialized' }));
        }
        return () => (active === runtime ? stopActivity() : Promise.resolve());
      });
      try {
        return await starting;
      } finally {
        starting = undefined;
      }
    },
  };
  const startHook: PoHeadlessHook = {
    event: 'tool_execution_start',
    handle: (event, executionContext) => {
      if (closed || stopping) return;
      const runtime = active;
      const toolCallId = stringValue(event, 'toolCallId');
      const toolName = stringValue(event, 'toolName');
      if (runtime === undefined || runtime.context.sessionId !== executionContext.sessionId || !toolCallId || !toolName)
        return;
      return track(async () => {
        const hookStartedAt = Date.now();
        const admitted = await editTracker.start(toolCallId, toolName, event.args, executionContext.cwd);
        if (!admitted || active !== runtime) return;
        toolStartedAt.set(toolCallId, hookStartedAt);
        await record('po_file_edit.edit_started', 'Debug', {
          'tool.name': ['write', 'edit', 'bash', 'exec'].includes(toolName) ? toolName : 'other',
          hook_ms: Date.now() - hookStartedAt,
        });
      });
    },
  };
  const endHook: PoHeadlessHook = {
    event: 'tool_execution_end',
    handle: (event, executionContext) => {
      if (closed || stopping) return;
      const runtime = active;
      const toolCallId = stringValue(event, 'toolCallId');
      const toolName = stringValue(event, 'toolName');
      if (runtime === undefined || runtime.context.sessionId !== executionContext.sessionId || !toolCallId || !toolName)
        return;
      return track(async () => {
        const startedAt = toolStartedAt.get(toolCallId);
        if (startedAt === undefined) return;
        toolStartedAt.delete(toolCallId);
        const hookStartedAt = Date.now();
        const isError = event.isError === true;
        await editTracker.end(toolCallId, isError, executionContext.cwd);
        if (active !== runtime) return;
        await publish(runtime);
        await record('po_file_edit.edit_finished', 'Debug', {
          'tool.name': ['write', 'edit', 'bash', 'exec'].includes(toolName) ? toolName : 'other',
          'tool.result.error': isError,
          ...failureAttributes(event.result),
          ...(startedAt === undefined ? {} : { duration_ms: Date.now() - startedAt }),
          hook_ms: Date.now() - hookStartedAt,
          outcome: isError ? 'failed' : 'completed',
        });
      });
    },
  };
  const changes: PoFileEditChanges = {
    sessionId: agent.context.sessionId,
    subscribe: changeListeners.subscribe,
    flush: () => editTracker.flush(),
  };
  return {
    changes,
    api: [fileEditsApi],
    activities: [activity],
    hooks: [startHook, endHook],
    onDispose: dispose,
  };
}
