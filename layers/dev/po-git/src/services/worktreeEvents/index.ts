import type { PoDirectEventBus } from '@agimon-ai/po-core/hubChannel';
import type { PoRunnerLaunchService } from '@agimon-ai/po-session/runnerLaunch';
import { Cause, Effect, Deferred } from 'effect';

import { WORKTREE_SETUP_EVENT, WORKTREE_SETUP_RUNNER, WORKTREE_SETUP_TIMEOUT_MS } from '../../constants/git';
import type { WorktreeRecord, WorktreeSetupStage } from '../../types/worktreeRegistry';
import { runGitProgram, type GitInvocation } from '../gitEffect';

export const GIT_WORKTREE_LIFECYCLE_EVENT = 'git_worktree_lifecycle';
export const GIT_WORKTREE_MESSAGE_EVENT = 'git_worktree_message';
/**
 * A session's checkout may have changed: a tool call ended, or the agent
 * settled. Carries nothing but its version; the '# diff' channel recomputes.
 */
export const GIT_SESSION_CHANGED_EVENT = 'git_session_changed';
export const WORKTREE_MESSAGE_VERSION = 1 as const;
export const MAX_WORKTREE_MESSAGE_BYTES = 64 * 1024;
export const MAX_WORKTREE_INBOX_MESSAGES = 100;

export interface WorktreeLifecycleEvent {
  readonly version: typeof WORKTREE_MESSAGE_VERSION;
  readonly repositoryRoot: string;
}

/** Tells both sides of each changed worktree, so the parent's and the child's panels refresh. */
export function announceWorktreeChanges(
  directEvents: PoDirectEventBus,
  records: readonly Pick<WorktreeRecord, 'sessionId' | 'parentSessionId' | 'repositoryRoot'>[],
): void {
  for (const record of records)
    for (const target of new Set([record.sessionId, record.parentSessionId ?? record.sessionId])) {
      const event: WorktreeLifecycleEvent = {
        version: WORKTREE_MESSAGE_VERSION,
        repositoryRoot: record.repositoryRoot,
      };
      directEvents.publish(GIT_WORKTREE_LIFECYCLE_EVENT, target, event);
    }
}

export type WorktreeMessageParty = 'parent' | 'child';

export interface WorktreeMessage {
  readonly version: typeof WORKTREE_MESSAGE_VERSION;
  readonly worktreeId: string;
  readonly fromSessionId: string;
  readonly from: WorktreeMessageParty;
  readonly text: string;
  readonly sentAt: string;
}

export interface WorktreeMessageInbox {
  send(targetSessionId: string, message: WorktreeMessage): void;
  receive(worktreeId: string): WorktreeMessage[];
  close(): void;
}

function isMessageParty(value: unknown): value is WorktreeMessageParty {
  return value === 'parent' || value === 'child';
}

function parseMessage(value: unknown): WorktreeMessage | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Partial<WorktreeMessage>;
  if (record.version !== WORKTREE_MESSAGE_VERSION) return undefined;
  if (typeof record.worktreeId !== 'string' || record.worktreeId === '') return undefined;
  if (typeof record.fromSessionId !== 'string' || record.fromSessionId === '') return undefined;
  if (!isMessageParty(record.from)) return undefined;
  if (typeof record.text !== 'string' || record.text === '') return undefined;
  if (new TextEncoder().encode(record.text).length > MAX_WORKTREE_MESSAGE_BYTES) return undefined;
  if (typeof record.sentAt !== 'string' || record.sentAt === '') return undefined;
  return record as WorktreeMessage;
}

export function createWorktreeMessageInbox(directEvents: PoDirectEventBus, sessionId: string): WorktreeMessageInbox {
  if (sessionId === '') throw new Error('The Git message service requires a session identity.');
  const messages = new Map<string, WorktreeMessage[]>();
  const unsubscribe = directEvents.subscribe(GIT_WORKTREE_MESSAGE_EVENT, sessionId, (payload) => {
    const message = parseMessage(payload);
    if (message === undefined) return;
    const inbox = messages.get(message.worktreeId) ?? [];
    if (inbox.length >= MAX_WORKTREE_INBOX_MESSAGES) inbox.shift();
    inbox.push(message);
    messages.set(message.worktreeId, inbox);
  });
  let closed = false;
  return {
    send(targetSessionId, message) {
      if (closed) throw new Error('The Git message service is closed.');
      directEvents.publish(GIT_WORKTREE_MESSAGE_EVENT, targetSessionId, message);
    },
    receive(worktreeId) {
      if (closed) return [];
      const inbox = messages.get(worktreeId);
      if (inbox === undefined) return [];
      messages.delete(worktreeId);
      return inbox;
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      messages.clear();
    },
  };
}

export function isWorktreeLifecycleEvent(value: unknown): value is WorktreeLifecycleEvent {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Partial<WorktreeLifecycleEvent>;
  return (
    record.version === WORKTREE_MESSAGE_VERSION &&
    typeof record.repositoryRoot === 'string' &&
    record.repositoryRoot !== ''
  );
}

/**
 * One bounded issue/receipt on the trusted host bus. Timeout and cancellation
 * overwrite the retained request so a late receiver cannot run abandoned setup.
 * There are deliberately no retries: a lost receipt can mean the runner exists.
 */
export function startWorktreeSetup(
  directEvents: PoDirectEventBus,
  sessionId: string,
  command: string,
  signal?: AbortSignal,
  invocation?: GitInvocation,
): Promise<WorktreeSetupStage> {
  const program = Effect.gen(function* () {
    const requestId = crypto.randomUUID();
    const result = yield* Deferred.make<WorktreeSetupStage>();
    let confirmed = false;
    const receive = (value: unknown) => {
      if (!value || typeof value !== 'object') return;
      const receipt = value as { version?: unknown; kind?: unknown; requestId?: unknown; stage?: unknown };
      if (receipt.version !== 1 || receipt.kind !== 'receipt' || receipt.requestId !== requestId) return;
      if (receipt.stage === 'started' || receipt.stage === 'failed' || receipt.stage === 'unconfirmed')
        Deferred.doneUnsafe(result, Effect.succeed(receipt.stage));
    };
    yield* Effect.acquireRelease(
      Effect.sync(() => directEvents.subscribe(WORKTREE_SETUP_EVENT, sessionId, receive)),
      (unsubscribe) =>
        Effect.sync(() => {
          unsubscribe();
          if (!confirmed)
            directEvents.publish(WORKTREE_SETUP_EVENT, sessionId, { version: 1, kind: 'cancel', requestId });
        }),
    );
    directEvents.publish(WORKTREE_SETUP_EVENT, sessionId, { version: 1, kind: 'request', requestId, command });
    const stage = yield* Deferred.await(result).pipe(
      Effect.timeoutOrElse({
        duration: WORKTREE_SETUP_TIMEOUT_MS,
        orElse: () => Effect.succeed('unconfirmed' as const),
      }),
    );
    confirmed = stage !== 'unconfirmed';
    return stage;
  });
  return runGitProgram(Effect.scoped(program), invocation, signal).catch((error: unknown) => {
    if (signal?.aborted) return 'unconfirmed' as const;
    throw error;
  });
}

/**
 * Runs only under the child's runner service injection. This receiver never
 * reads the registry: the parent can hold its transaction through the receipt.
 * Consuming retained requests synchronously prevents a remount replaying setup.
 */
export function receiveWorktreeSetup(
  directEvents: PoDirectEventBus,
  sessionId: string,
  cwd: string,
  runner: Pick<PoRunnerLaunchService, 'start'>,
  signal?: AbortSignal,
  onNotice?: (message: string) => void,
  invocation?: GitInvocation,
): () => void {
  const pending = new Map<string, AbortController>();
  const seen = new Set<string>();
  let closed = false;
  let unsubscribe = () => {};
  const receipt = (requestId: string, stage: WorktreeSetupStage) =>
    directEvents.publish(WORKTREE_SETUP_EVENT, sessionId, { version: 1, kind: 'receipt', requestId, stage });
  const close = () => {
    if (closed) return;
    closed = true;
    unsubscribe();
    signal?.removeEventListener('abort', close);
    for (const [requestId, controller] of pending) {
      controller.abort();
      receipt(requestId, 'unconfirmed');
    }
    pending.clear();
  };
  if (signal?.aborted) return close;
  unsubscribe = directEvents.subscribe(
    WORKTREE_SETUP_EVENT,
    sessionId,
    (value) => {
      if (closed || !value || typeof value !== 'object') return;
      const event = value as { version?: unknown; kind?: unknown; requestId?: unknown; command?: unknown };
      if (event.version !== 1 || typeof event.requestId !== 'string' || !event.requestId) return;
      const requestId = event.requestId;
      if (event.kind === 'cancel') {
        pending.get(requestId)?.abort();
        return;
      }
      if (event.kind !== 'request' || typeof event.command !== 'string' || !event.command.trim() || seen.has(requestId))
        return;
      seen.add(requestId);
      const command = event.command;
      const controller = new AbortController();
      pending.set(requestId, controller);
      // This is before the first await, including a synchronous replayLatest.
      directEvents.publish(WORKTREE_SETUP_EVENT, sessionId, { version: 1, kind: 'consumed', requestId });
      const launch = Effect.tryPromise({
        try: () =>
          runner.start({ name: WORKTREE_SETUP_RUNNER, command: [command], cwd, wakeOnExit: true }, controller.signal),
        catch: (cause) => new Cause.UnknownError(cause),
      });
      void runGitProgram(launch, invocation, controller.signal)
        .then(() => {
          if (!controller.signal.aborted && !closed) receipt(requestId, 'started');
        })
        .catch((error: unknown) => {
          if (closed) return;
          if (controller.signal.aborted) return receipt(requestId, 'unconfirmed');
          receipt(requestId, 'failed');
          // Runner messages can contain the setup command. Report only the error category.
          onNotice?.(`Worktree setup runner failed (${error instanceof Error ? error.name : 'unknown error'}).`);
        })
        .finally(() => pending.delete(requestId));
    },
    { replayLatest: true },
  );
  signal?.addEventListener('abort', close, { once: true });
  if (signal?.aborted) close();
  return close;
}

export function isSessionChangedEvent(value: unknown): boolean {
  return (
    typeof value === 'object' && value !== null && (value as { version?: unknown }).version === WORKTREE_MESSAGE_VERSION
  );
}
