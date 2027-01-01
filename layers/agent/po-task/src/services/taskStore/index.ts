import type { EntryMetadata } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Effect, Exit, type Path } from 'effect';

import { CorruptStoreError, TaskPersistenceError } from '../../dataTypes/taskStoreErrors';
import {
  emptyDocument,
  isDelegationActive,
  STORE_SCHEMA_VERSION,
  type Task,
  type TaskDocument,
  type TaskRoutineCoverage,
} from '../../models/task';
import { searchTasks, TaskDayIndex, type TaskSearch } from '../../models/taskSearch';
import {
  TASK_EVENT,
  type TaskErrorAttributes,
  type TaskEventName,
  type TaskFailureReporter,
} from '../../types/telemetry';
import { ActivePages } from '../contextContribution';
import { canonicalizeTasks } from '../invariants';
import { observeTaskCommit } from '../logSinkTelemetry/autonomy';
import { resolveStorePath, STORE_PATH_ENV } from '../paths';
import type { ProcessLivenessHost } from '../processLiveness';
import type { CompletionHook, CoverageHook } from '../taskService/type';
import { type completionOrigin, recordCompletions, retainedEvents } from './completions';
import { TaskPersistence } from './sync';

const MISSING_FILE_CODE = 'ENOENT';
const STORE_PATH_ATTRIBUTE = 'store.path';
const BACKUP_PATH_ATTRIBUTE = 'store.backup_path';
const MAX_UNREFERENCED_TOMBSTONES = 50;

export interface TranscriptNotice {
  requestId: string;
  sessionId: string;
  conversationId?: string;
  customType: string;
  content: string;
  display: boolean;
  /** History metadata of the transcript copy; absent on records written before it existed. */
  metadata?: EntryMetadata;
}

export interface TranscriptRecord extends TranscriptNotice {
  createdAt: number;
  count: number;
}

/** Only the inclusive committed range is visible. head - 1 may still need unlinking after a crash. */
interface TranscriptQueue {
  id: string;
  head: number;
  tail: number;
}

type StoredTask = Task & { transcriptPublished?: boolean };
type StoredDocument = Omit<TaskDocument, 'tasks'> & { transcriptQueue?: TranscriptQueue; tasks: StoredTask[] };

function queueOf(raw: StoredDocument): TranscriptQueue | undefined {
  const queue = raw.transcriptQueue;
  if (queue === undefined) return;
  if (
    !queue ||
    typeof queue.id !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(queue.id) ||
    !Number.isSafeInteger(queue.head) ||
    !Number.isSafeInteger(queue.tail) ||
    queue.head < 1 ||
    queue.tail < 1 ||
    queue.head > queue.tail + 1
  ) {
    throw new Error('Invalid Task transcript queue');
  }
  return queue;
}

function pendingCount(queue?: TranscriptQueue): number | undefined {
  // A cleanup-only queue must still wake the worker after a crash.
  if (!queue) return 0;
  return queue.head > queue.tail ? undefined : queue.tail - queue.head + 1;
}

function recordPath(storePath: string, sequence: number): string {
  // Only the next slot may be overwritten, including an uncommitted first notice.
  return storePath + '.transcript.' + sequence;
}

function publicTask(task: StoredTask): Task {
  if (!('transcriptPublished' in task)) return task;
  const { transcriptPublished: _private, ...visible } = task;
  return visible;
}

async function checksum(queueId: string, payload: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(queueId + payload));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}
function validNotice(notice: TranscriptNotice): boolean {
  return (
    typeof notice.requestId === 'string' &&
    notice.requestId.length > 0 &&
    typeof notice.sessionId === 'string' &&
    (notice.conversationId === undefined || typeof notice.conversationId === 'string') &&
    typeof notice.customType === 'string' &&
    typeof notice.content === 'string' &&
    typeof notice.display === 'boolean' &&
    (notice.metadata === undefined ||
      (typeof notice.metadata === 'object' && notice.metadata !== null && !Array.isArray(notice.metadata)))
  );
}

export interface TaskStoreLogger {
  error(message: string, ...details: unknown[]): void;
}

export interface TaskStoreOptions {
  readonly path: Path.Path;
  completionOrigin?: (sessionId: string) => ReturnType<typeof completionOrigin>;
  invocation?: Effect.Success<typeof PoInvocation>;
  signal?: AbortSignal;
  cwd?: string;
  fileSystem?: FileSystem;
  hostProcess?: ProcessLivenessHost & { readonly pid: number };
  homeDirectory?: string;
  env?: Readonly<Record<string, string | undefined>>;
  storePath?: string;
  /** How long to wait for the advisory lock before the mutation fails with `storeLockTimeout`. */
  lockTimeoutMs?: number;
  /** Where swallowed failures go, so silent degradation stays visible. */
  report?: TaskFailureReporter;
  /** Fallback logger used when no telemetry reporter is configured. */
  logger?: TaskStoreLogger;
}

function normalizeRoutineCoverage(raw: unknown): TaskRoutineCoverage | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const candidate = raw as Record<string, unknown>;
  if (
    typeof candidate['profileKey'] !== 'string' ||
    candidate['profileKey'].length === 0 ||
    typeof candidate['standingSignature'] !== 'string' ||
    typeof candidate['sufficient'] !== 'boolean' ||
    typeof candidate['verifiedAt'] !== 'string' ||
    candidate['verifiedAt'].length === 0
  ) {
    return undefined;
  }
  return {
    profileKey: candidate['profileKey'],
    standingSignature: candidate['standingSignature'],
    sufficient: candidate['sufficient'],
    verifiedAt: candidate['verifiedAt'],
  };
}

/**
 * Coerce parsed JSON into a valid document.
 *
 * Throws `CorruptStoreError` when the content is not a task document, so the
 * caller can report it and move the file aside instead of silently emptying it.
 */
export function normalizeDocument(parsed: unknown): TaskDocument {
  const candidate = parsed && typeof parsed === 'object' ? (parsed as Partial<TaskDocument>) : undefined;
  if (!candidate || !Array.isArray(candidate.tasks))
    throw new CorruptStoreError({ message: 'Task store is not a task document' });

  const tasks = canonicalizeTasks(
    candidate.tasks
      .filter(
        (task): task is Task => Boolean(task) && typeof task === 'object' && typeof (task as Task).id === 'number',
      )
      .map((task) => publicTask(task)),
  );
  const maxId = tasks.reduce((max, task) => Math.max(max, task.id), 0);
  const routineCoverage = normalizeRoutineCoverage(candidate.routineCoverage);
  return {
    version: typeof candidate.version === 'number' ? candidate.version : STORE_SCHEMA_VERSION,
    rev: typeof candidate.rev === 'number' ? candidate.rev : 0,
    nextId: typeof candidate.nextId === 'number' && candidate.nextId > maxId ? candidate.nextId : maxId + 1,
    tasks,
    ...(candidate.completionEvents !== undefined ? { completionEvents: retainedEvents(candidate, Date.now()) } : {}),
    ...(candidate.completionCoverage === 'partial' || candidate.completionCoverage === 'complete'
      ? { completionCoverage: candidate.completionCoverage }
      : {}),
    ...(routineCoverage ? { routineCoverage } : {}),
  };
}

/**
 * File-backed task store shared by one root session and its delegated children.
 *
 * Durability model: the JSON file is the source of truth. Mutations are
 * read-modify-write under an advisory lock so concurrent delegated processes
 * cannot clobber each other, and writes land via temp-file rename so a
 * crash mid-write can never leave a partial document behind. A corrupt file is
 * renamed to `<store>.corrupt.<ms>` before the next write, never overwritten.
 *
 * Only the main agent mutates: the `tasks` namespace and `task` tool refuse
 * writes from child sessions, which keep read access.
 */
export class TaskStore {
  storePath: string;

  private readonly cwd: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  completionHook?: CompletionHook;
  coverageHook?: CoverageHook;
  private cached: TaskDocument = emptyDocument();
  readonly activePages = new ActivePages();
  private readonly dayIndex = new TaskDayIndex();
  private backlog?: number;
  private readonly listeners = new Set<(document: TaskDocument) => void>();
  private readonly invocation?: TaskStoreOptions['invocation'];
  private readonly signal?: AbortSignal;
  private readonly persistence: TaskPersistence;
  private readonly report?: TaskFailureReporter;
  private readonly logger: TaskStoreLogger;

  private readonly path: Path.Path;
  private sessionId = '';
  private readonly origin?: TaskStoreOptions['completionOrigin'];
  constructor(options: TaskStoreOptions) {
    this.origin = options.completionOrigin;
    this.path = options.path;
    this.invocation = options.invocation;
    this.signal = options.signal;
    this.cwd = options.cwd ?? '/';
    this.env = options.homeDirectory ? { ...options.env, HOME: options.homeDirectory } : (options.env ?? {});
    this.storePath = options.storePath ?? resolveStorePath(this.path, this.cwd, this.env);
    this.persistence = new TaskPersistence(options, () => this.storePath);
    this.report = options.report;
    this.logger = options.logger ?? { error() {} };
  }

  /** Bind a default store to the current session tree before reading it. */
  configureSession(sessionKey: string): void {
    this.sessionId = sessionKey;
    this.activePages.clear();
    if (this.env[STORE_PATH_ENV]?.trim()) return;
    this.storePath = resolveStorePath(this.path, this.cwd, this.env, sessionKey);
    this.cached = emptyDocument();
    this.backlog = undefined;
  }

  /** Last document read from disk, without hitting the filesystem. */
  get snapshot(): TaskDocument {
    return this.cached;
  }

  /** Read the latest atomic file without taking the mutation lock or publishing a possibly older snapshot. */
  async readFresh(files?: FileSystem): Promise<TaskDocument> {
    const path = this.storePath;
    const errors: unknown[] = [];
    const document = await this.readAsync(
      () => false,
      (error) => errors.push(error),
      files,
    );
    if (this.storePath !== path) throw new Error('Task store path changed during snapshot.');
    if (errors.length) throw new Error('Task snapshot read failed.', { cause: errors[0] });
    return document;
  }

  async search(filter: TaskSearch, timeZone?: () => string | undefined) {
    const path = this.storePath;
    const document = await this.readFresh();
    const result = await searchTasks(document, this.dayIndex, filter, timeZone?.(), (payload) =>
      checksum(JSON.stringify(path), payload),
    );
    if (path !== this.storePath) throw new Error('Task store path changed during search.');
    return result;
  }

  async readAsync(
    shouldApply: () => boolean = () => true,
    onReadError?: (error: unknown) => void,
    files?: FileSystem,
  ): Promise<TaskDocument> {
    const storePath = this.storePath;
    const { document, count } = await this.readDocumentAsync(storePath, onReadError, files);
    if (!shouldApply() || storePath !== this.storePath) return document;
    this.cached = document;
    this.backlog = count;
    return document;
  }

  /** Fail-open read: any failure is reported and yields an empty document. */
  private async readDocumentAsync(
    storePath: string = this.storePath,
    onReadError?: (error: unknown) => void,
    files?: FileSystem,
  ): Promise<{ document: TaskDocument; count?: number }> {
    try {
      const stored = await this.readStrict(storePath, files);
      return { document: normalizeDocument(stored), count: pendingCount(queueOf(stored)) };
    } catch (error) {
      if ((error as { code?: string }).code === MISSING_FILE_CODE) return { document: emptyDocument(), count: 0 };
      this.reportError(TASK_EVENT.storeReadFailed, error, { [STORE_PATH_ATTRIBUTE]: storePath });
      try {
        onReadError?.(error);
      } catch (callbackError) {
        this.reportError(TASK_EVENT.storeReadFailed, callbackError, { [STORE_PATH_ATTRIBUTE]: storePath });
      }
      return { document: emptyDocument() };
    }
  }

  /** Parse without stripping private state; never quarantine an unrecognized queue. */
  private async readStrict(storePath: string, files?: FileSystem): Promise<StoredDocument> {
    if (files) {
      const result = await files.readTextFile(storePath, BACKGROUND_CONTEXT);
      if (result.ok) return JSON.parse(result.value);
      const error = new Error(result.error.message);
      if (result.error.code === 'not_found') Object.assign(error, { code: MISSING_FILE_CODE });
      throw error;
    }
    return JSON.parse(await this.persistence.read(storePath));
  }

  /**
   * Read for a mutation. A missing file starts empty and corrupt content is
   * reported and returned as `corrupt` so a commit can move it aside first.
   * Any other read failure throws, so an unreadable file is never overwritten.
   */
  private async readForMutation(
    storePath: string,
  ): Promise<{ document: TaskDocument; stored?: StoredDocument; corrupt?: Error }> {
    try {
      const stored = await this.readStrict(storePath);
      return { document: normalizeDocument(stored), stored };
    } catch (error) {
      if ((error as { code?: string } | null)?.code === MISSING_FILE_CODE) return { document: emptyDocument() };
      if (!(error instanceof SyntaxError || error instanceof CorruptStoreError)) {
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
      this.reportError(TASK_EVENT.storeReadFailed, error, { [STORE_PATH_ATTRIBUTE]: storePath });
      // Keep rev and nextId moving forward so clients and ids never step back.
      const document = { ...emptyDocument(), rev: this.cached.rev, nextId: Math.max(this.cached.nextId, 1) };
      return { document, corrupt: error };
    }
  }

  private async quarantine(storePath: string, cause: Error): Promise<void> {
    const backup = await this.persistence.quarantine(storePath);
    this.reportError(TASK_EVENT.storeQuarantined, new Error(`${cause.message}; moved aside to ${backup}`), {
      [STORE_PATH_ATTRIBUTE]: storePath,
      [BACKUP_PATH_ATTRIBUTE]: backup,
    });
  }

  // Once a commit starts, let host I/O settle before releasing ownership, even on cancellation.
  private async withLock<T>(use: () => Promise<T>, caller?: AbortSignal): Promise<T> {
    const signal = caller && this.signal ? AbortSignal.any([caller, this.signal]) : (caller ?? this.signal);
    signal?.throwIfAborted();
    // MCP and direct library callers have no plugin runtime. Share the critical section.
    if (!this.invocation) {
      const release = await this.persistence.acquireLock(signal);
      try {
        return await use();
      } finally {
        await release();
      }
    }
    const attempt = <A>(operation: () => Promise<A>) =>
      Effect.tryPromise({
        try: operation,
        catch: (cause) =>
          new TaskPersistenceError({
            cause: cause instanceof Error ? cause : new Error('Task persistence failed', { cause }),
          }),
      });
    const exit = await this.invocation.runExit(
      Effect.acquireUseRelease(
        attempt(() => this.persistence.acquireLock(signal)),
        () => Effect.uninterruptible(attempt(use)),
        (release) => attempt(release),
      ),
      { signal },
    );
    if (Exit.isFailure(exit)) {
      if (Cause.hasInterruptsOnly(exit.cause)) signal?.throwIfAborted();
      const failure = Cause.squash(exit.cause);
      throw failure instanceof TaskPersistenceError ? failure.cause : failure;
    }
    return exit.value;
  }

  /**
   * Apply a mutation under the store lock.
   *
   * `mutate` receives the freshest on-disk document and returns either the next
   * document to commit or `undefined` for a read-only action (list/get), which
   * skips the write entirely so queries never bump `rev`. A corrupt file is
   * left alone by reads and moved aside only when a commit would replace it.
   */
  async mutate<T>(
    mutate: (
      document: TaskDocument,
      corrupt?: Error,
    ) => { document?: TaskDocument; value: T; transcript?: TranscriptNotice; verifiedDispatchKey?: string },
    signal?: AbortSignal,
  ): Promise<{ document: TaskDocument; value: T }> {
    const storePath = this.storePath;
    const outcome = await this.withLock(async () => {
      const { document: current, stored, corrupt } = await this.readForMutation(storePath);
      if (storePath !== this.storePath) throw new Error('Task store binding changed');
      const queue = stored && queueOf(stored);
      this.backlog = corrupt ? undefined : pendingCount(queue);
      this.cached = current;
      const mutation = mutate(structuredClone(current), corrupt);
      if (!mutation.document) {
        return { result: { document: current, value: mutation.value } };
      }
      const next = recordCompletions(
        current,
        mutation.document,
        () => this.origin?.(this.sessionId) ?? { workspaceId: '', sessionId: this.sessionId },
        mutation.verifiedDispatchKey,
      );
      if (corrupt) await this.quarantine(storePath, corrupt);
      const committed = await this.write(storePath, next, stored, mutation.transcript);
      return {
        result: { document: committed, value: mutation.value },
        notification: committed,
        previous: current,
      };
    }, signal);
    if (outcome.notification && storePath === this.storePath) {
      if (this.report) {
        try {
          observeTaskCommit(outcome.previous, outcome.notification, this.report.event);
        } catch {
          // A telemetry failure cannot invalidate a durable commit or suppress listeners.
        }
      }
      this.notifyCommitted(outcome.notification);
    }
    return outcome.result;
  }

  private notifyCommitted(committed: TaskDocument): void {
    for (const listener of this.listeners) {
      try {
        listener(committed);
      } catch (error) {
        this.reportError(TASK_EVENT.storeListenerFailed, error, { [STORE_PATH_ATTRIBUTE]: this.storePath });
      }
    }
  }

  private reportError(event: TaskEventName, error: unknown, attributes?: TaskErrorAttributes): void {
    if (this.report) {
      this.report.error(event, error, attributes);
      return;
    }
    this.logger.error(`[${event}]`, error, attributes);
  }

  get transcriptCount(): number | undefined {
    return this.backlog;
  }

  private async save(storePath: string, stored: StoredDocument): Promise<void> {
    const queue = queueOf(stored);
    await this.persistence.write(storePath, JSON.stringify(stored, undefined, 2) + '\n');
    if (storePath === this.storePath) this.backlog = pendingCount(queue);
  }

  /** The worker holds no store lock during a host write. Other owners may see this same key. */
  peekTranscript(): Promise<TranscriptRecord | undefined> {
    return this.visitTranscript();
  }

  /** Compare against the current head under lock, so late confirmations never consume the next item. */
  async ackTranscript(requestId: string): Promise<void> {
    await this.visitTranscript(requestId);
  }

  private async visitTranscript(confirmed?: string): Promise<TranscriptRecord | undefined> {
    const storePath = this.storePath;
    // Avoid creating a directory and lock on cold opens. A positive observation is rechecked
    // under lock: another owner may have advanced the queue in the meantime.
    if (!this.backlog && confirmed === undefined) {
      try {
        if (!queueOf(await this.readStrict(storePath))) return;
      } catch (error) {
        if ((error as { code?: string })?.code === MISSING_FILE_CODE) return;
        throw error;
      }
      if (storePath !== this.storePath) return;
    }
    return this.withLock(async () => {
      let stored: StoredDocument;
      try {
        stored = await this.readStrict(storePath);
      } catch (error) {
        if ((error as { code?: string })?.code !== MISSING_FILE_CODE) throw error;
        stored = emptyDocument();
      }
      if (storePath !== this.storePath) return;
      const queue = queueOf(stored);
      const count = queue ? queue.tail - queue.head + 1 : 0;
      this.backlog = pendingCount(queue);
      if (!queue) return;
      // After a crash only the last confirmed record may still be on disk. Do not advance
      // past another record until cleanup succeeds. Removal is idempotent on both hosts.
      if (queue.head > 1) await this.persistence.remove(recordPath(storePath, queue.head - 1));
      if (count) {
        const path = recordPath(storePath, queue.head);
        const payload = await this.persistence.read(path);
        let record: TranscriptNotice & { createdAt: number; sequence: number };
        try {
          const { digest, body } = JSON.parse(payload);
          if (typeof body !== 'string' || digest !== (await checksum(queue.id, body)))
            throw new Error('Invalid digest');
          record = JSON.parse(body);
        } catch {
          // SyntaxError may contain excerpts of private output.
          throw new Error('Unreadable Task transcript record');
        }
        if (
          !record ||
          !validNotice(record) ||
          record.sequence !== queue.head ||
          !Number.isSafeInteger(record.createdAt)
        ) {
          throw new Error('Invalid Task transcript record');
        }
        if (storePath !== this.storePath) return;
        if (confirmed === undefined) {
          const { sequence: _sequence, ...notice } = record;
          return { ...notice, count };
        }
        if (record.requestId !== confirmed) return;
        queue.head++;
        await this.save(storePath, stored);
        await this.persistence.remove(path);
        if (queue.head <= queue.tail) return;
      }
      // Also reclaim an unpublished next slot if publication failed immediately before the drain.
      await this.persistence.remove(recordPath(storePath, queue.tail + 1));
      delete stored.transcriptQueue;
      await this.save(storePath, stored);
      return;
    });
  }

  private async write(
    storePath: string,
    document: TaskDocument,
    previous?: StoredDocument,
    transcript?: TranscriptNotice,
  ): Promise<TaskDocument> {
    // Only explicitly deleted, unreferenced history is disposable. Completed
    // tasks stay on the board, and even deleted rows may still anchor an edge.
    const referenced = new Set(document.tasks.flatMap((task) => task.blockedBy ?? []));
    const disposable = document.tasks
      .filter(
        (task) => task.status === 'deleted' && !task.binding && !referenced.has(task.id) && !isDelegationActive(task),
      )
      .sort((a, b) => {
        const aTime = Date.parse(a.updatedAt ?? a.createdAt ?? '') || 0;
        const bTime = Date.parse(b.updatedAt ?? b.createdAt ?? '') || 0;
        return bTime - aTime || b.id - a.id;
      });
    const removed = new Set(disposable.slice(MAX_UNREFERENCED_TOMBSTONES).map((task) => task.id));
    const next: TaskDocument = {
      ...document,
      tasks: document.tasks.filter((task) => !removed.has(task.id)),
      version: STORE_SCHEMA_VERSION,
      rev: document.rev + 1,
    };
    const published = new Set<string>();
    for (const task of previous?.tasks ?? []) {
      if (task?.transcriptPublished && task.delegation) published.add(task.delegation.requestId);
    }
    let queue = previous && queueOf(previous);
    // A rejected admission can return to pending and be claimed again. Its original copy may
    // already have been reclaimed. Keep just one private bit for that delegation until admission.
    if (transcript && !published.has(transcript.requestId)) {
      if (!validNotice(transcript)) throw new Error('Invalid Task transcript notice');
      queue ??= { id: crypto.randomUUID(), head: 1, tail: 0 };
      if (!Number.isSafeInteger(queue.tail + 2)) throw new Error('Task transcript queue full');
      queue.tail++;
      const body = JSON.stringify({ ...transcript, createdAt: Date.now(), sequence: queue.tail });
      const digest = await checksum(queue.id, body);
      await this.persistence.write(recordPath(storePath, queue.tail), JSON.stringify({ body, digest }));
      published.add(transcript.requestId);
    }
    const tasks = published.size
      ? next.tasks.map((task) => {
          const delegation = task.delegation;
          return delegation && delegation.delivery !== 'admitted' && published.has(delegation.requestId)
            ? { ...task, transcriptPublished: true }
            : task;
        })
      : next.tasks;
    // The document rename publishes both the claim and the sidecar. A failed rename leaves
    // only an unreachable record, never an unrecorded wake or a partially readable notice.
    await this.save(storePath, { ...next, tasks, transcriptQueue: queue });
    if (storePath === this.storePath) this.cached = next;
    return next;
  }

  /**
   * Listen for commits made through this store instance.
   *
   * Live cross-process updates use the owning session's direct event bus. This
   * listener publishes local commits to that bus and never watches the filesystem.
   */
  onExternalChange(listener: (document: TaskDocument) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  dispose(): void {
    this.listeners.clear();
  }
}
