import type {
  PoChildSessionEvent,
  PoChildSessionHandle,
  PoChildSessionInput,
  PoChildSessionIntercom,
  PoChildSessionRequest,
  PoChildSessionSender,
  PoChildSessionServiceProvider,
  PoReportedChildRun,
  PoStoredChildRun,
} from '@agimon-ai/po-core/childSession';
import { Deferred, Effect, Exit } from 'effect';

import type { AsyncJobTracker, NativeAsyncJobProjection } from '../asyncJobTracker';
import type { NativeRunProjectionSink } from '../nativeRunProjection';
import type { CompletionNotifierContract } from '../notify';
import { runTeamEffect, type TeamInvocation } from '../runWithConcurrency';
import type { SessionScope } from '../sessionPaths';
import type { NativeRunCompletion, NativeRunWaiter } from './type';

/**
 * The root session's agent. Every Team launcher except the browser's is one of
 * its tools, so it is who sent a task or steer that arrives through them.
 */
export const MAIN_AGENT_SENDER: PoChildSessionSender = { kind: 'agent', id: 'main', name: 'Main agent' };
/** The person at the browser, who launches and guides runs from the Agents tab. */
export const HUMAN_SENDER: PoChildSessionSender = { kind: 'human', name: 'You' };
/** Team-owned run identity, stored beside the shared child request as its `meta`. */
export interface NativeRunIdentity {
  readonly identity: string;
  readonly inline: boolean;
  readonly purpose?: 'background-review';
  /** Owned by a code-mode continuation, never resumed independently. */
  readonly awaited?: boolean;
  /** Completion returns to a preinstalled waiter instead of waking the main agent. Independent of lifecycle. */
  readonly delivery?: 'silent';
  /** The agent definition as resolved at launch, so a later catalog edit cannot rewrite it. */
  readonly agentDescription?: string;
  readonly agentFilePath?: string;
  /** The po-task item this run works on, named in its completion wake. */
  readonly teamTask?: { readonly id: string; readonly subject: string; readonly requestId?: string };
  /** Modes selected in the parent when the run launched, for tagging its result in history. */
  readonly originModes?: readonly string[];
  /** Plan flavor in the parent when the run launched in Plan mode. */
  readonly planFlavor?: string;
}

export interface NativeRunCoordinatorContract {
  start(
    sessionId: string,
    request: PoChildSessionRequest,
    identity?: NativeRunIdentity,
    signal?: AbortSignal,
  ): Promise<PoChildSessionHandle>;
  /** Re-attaches a run its session stored before a restart; the child resumes with the session. */
  restore(
    sessionId: string,
    run: PoStoredChildRun,
    intercom?: PoChildSessionIntercom,
  ): Promise<PoChildSessionHandle | undefined>;
  /** Continues a finished run on its own saved conversation with `input` as its next message. */
  resume?(
    sessionId: string,
    scope: SessionScope,
    run: Pick<PoChildSessionRequest, 'runId' | 'agent' | 'task' | 'cwd'>,
    input: PoChildSessionInput,
    identity?: NativeRunIdentity,
    intercom?: PoChildSessionIntercom,
  ): Promise<PoChildSessionHandle>;
  get(sessionId: string, runId: string): PoChildSessionHandle | undefined;
  status(sessionId: string, runId: string): NativeAsyncJobProjection | undefined;
  /** A reported run's stored outcome, read when it is no longer tracked, such as after a restart. */
  reported?(runId: string): Promise<PoReportedChildRun | undefined>;
  steer(sessionId: string, runId: string, message: PoChildSessionInput, signal?: AbortSignal): Promise<void>;
  stop(sessionId: string, runId: string, reason?: string): Promise<void>;
  close(): Promise<void>;
}

interface NativeRunEntry {
  readonly sessionId: string;
  readonly scope: SessionScope;
  readonly request: Pick<PoChildSessionRequest, 'runId' | 'agent' | 'task' | 'cwd'>;
  readonly identity?: NativeRunIdentity;
  /** Set per resume and stored in `meta`, so each resumed completion is a new report and a restart's replay is not. */
  readonly leg?: string;
  readonly handle: PoChildSessionHandle;
  unsubscribe?: () => void;
  startedAt?: number;
  terminal: boolean;
}

function terminalState(event: PoChildSessionEvent): 'completed' | 'failed' | 'stopped' | undefined {
  return event.state === 'completed' || event.state === 'failed' || event.state === 'stopped' ? event.state : undefined;
}

function entryKey(sessionId: string, runId: string): string {
  return JSON.stringify([sessionId, runId]);
}

/** A run's identity from the `meta` that `start` stored with its request. */
export function parseRunIdentity(meta: PoStoredChildRun['request']['meta']): NativeRunIdentity | undefined {
  if (typeof meta?.identity !== 'string') return undefined;
  return {
    identity: meta.identity,
    inline: meta.inline === true,
    ...(meta.purpose === 'background-review' ? { purpose: meta.purpose } : {}),
    ...(meta.awaited === true ? { awaited: true } : {}),
    ...(meta.delivery === 'silent' ? { delivery: 'silent' as const } : {}),
    ...(typeof meta.agentDescription === 'string' ? { agentDescription: meta.agentDescription } : {}),
    ...(typeof meta.agentFilePath === 'string' ? { agentFilePath: meta.agentFilePath } : {}),
    ...(Array.isArray(meta.originModes) && meta.originModes.every((mode) => typeof mode === 'string')
      ? { originModes: [...(meta.originModes as string[])] }
      : {}),
    ...(typeof meta.planFlavor === 'string' ? { planFlavor: meta.planFlavor } : {}),
    ...(isTeamTask(meta.teamTask)
      ? {
          teamTask: {
            id: meta.teamTask.id,
            subject: meta.teamTask.subject,
            ...(typeof meta.teamTask.requestId === 'string' ? { requestId: meta.teamTask.requestId } : {}),
          },
        }
      : {}),
  };
}

function isTeamTask(value: unknown): value is { id: string; subject: string; requestId?: unknown } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { subject?: unknown }).subject === 'string'
  );
}

/** A stored run's identity, as `start` put it in the request's `meta`. */
export function storedRunIdentity(run: PoStoredChildRun): NativeRunIdentity | undefined {
  return parseRunIdentity(run.request.meta);
}

export class NativeRunCoordinator implements NativeRunCoordinatorContract {
  private readonly entries = new Map<string, NativeRunEntry>();
  private readonly waiters = new Map<string, (completion: NativeRunCompletion) => void>();
  private readonly handoffs = new Set<Promise<void>>();
  private readonly handoffTokens = new Map<string, number>();
  private readonly runWrites = new Map<string, Promise<void>>();
  private nextToken = 0;
  private closed = false;
  private closing: Promise<void> | undefined;

  constructor(
    private readonly childSessions: PoChildSessionServiceProvider | undefined,
    private readonly tracker: AsyncJobTracker,
    private readonly notifier?: CompletionNotifierContract,
    private readonly projection?: NativeRunProjectionSink,
    private readonly invocation?: TeamInvocation,
  ) {}

  private service() {
    if (this.closed) throw new Error('The native Team run coordinator is closed.');
    const service = this.childSessions?.get();
    if (!service) throw new Error('The in-process Pi child-session service is unavailable.');
    return service;
  }

  async start(
    sessionId: string,
    request: PoChildSessionRequest,
    identity?: NativeRunIdentity,
    signal?: AbortSignal,
  ): Promise<PoChildSessionHandle> {
    signal?.throwIfAborted();
    if (!sessionId.trim()) throw new Error('Native child runs require a session identity.');
    const childRequest = {
      ...request,
      ...(identity ? { meta: { ...request.meta, ...JSON.parse(JSON.stringify(identity)) } } : {}),
    };
    const service = this.service();
    const handle = await (signal ? service.start(childRequest, signal) : service.start(childRequest));
    return this.adopt(sessionId, request.scope, request, handle, identity);
  }

  async restore(
    sessionId: string,
    run: PoStoredChildRun,
    intercom?: PoChildSessionIntercom,
  ): Promise<PoChildSessionHandle | undefined> {
    const service = this.service();
    if (storedRunIdentity(run)?.awaited) {
      if (!service.abandon) throw new Error('This child-session service cannot abandon orphaned awaited runs.');
      await service.abandon(run.request.runId);
      const message = 'Interrupted: the owning code-mode continuation did not survive the session restart.';
      const projection: NativeAsyncJobProjection = {
        runId: run.request.runId,
        agent: run.request.agent,
        ...(run.request.meta?.purpose === 'background-review' ? { purpose: run.request.meta.purpose } : {}),
        identity: storedRunIdentity(run)?.identity,
        inline: true,
        task: run.request.task,
        cwd: run.request.cwd,
        runtime: 'pi',
        status: 'stopped',
        startedAt: Date.now(),
        updatedAt: Date.now(),
        summary: message,
        error: message,
      };
      this.tracker.upsertNative(sessionId, run.request.scope, projection);
      this.projection?.publish(sessionId, projection);
      this.tracker.acknowledgeHandoff(sessionId, run.request.runId);
      return undefined;
    }
    if (!service.restore) throw new Error('This child-session service cannot restore runs.');
    const handle = await service.restore(run.request.runId, intercom ? { intercom } : undefined);
    const leg = run.request.meta?.leg;
    return this.adopt(
      sessionId,
      run.request.scope,
      run.request,
      handle,
      storedRunIdentity(run),
      typeof leg === 'string' ? leg : undefined,
    );
  }

  // The child service persists by run id, not leg. Reserve the slot before calling
  // host code, which may synchronously re-enter the coordinator.
  private async serializeWrite<T>(key: string, write: () => Promise<T>): Promise<T> {
    const previous = this.runWrites.get(key);
    const gate = Deferred.makeUnsafe<void>();
    // Keep the serialization gate outside the plugin invocation so shutdown/reload drains finish cleanly.
    const current = runTeamEffect(Deferred.await(gate));
    this.runWrites.set(key, current);
    try {
      if (previous) await previous;
      return await write();
    } finally {
      if (this.runWrites.get(key) === current) this.runWrites.delete(key);
      Deferred.doneUnsafe(gate, Exit.void);
    }
  }

  async resume(
    sessionId: string,
    scope: SessionScope,
    run: Pick<PoChildSessionRequest, 'runId' | 'agent' | 'task' | 'cwd'>,
    input: PoChildSessionInput,
    identity?: NativeRunIdentity,
    intercom?: PoChildSessionIntercom,
  ): Promise<PoChildSessionHandle> {
    const key = entryKey(sessionId, run.runId);
    return this.serializeWrite(key, async () => {
      const service = this.service();
      if (!service.resume) throw new Error('This host cannot resume finished subagent runs.');
      const leg = crypto.randomUUID();
      const handle = await service.resume(run.runId, input, {
        ...(intercom ? { intercom } : {}),
        // Replaced, never merged: a resumed run is awaited or silent only when its resumer says so, whatever its first
        // launch was. A steer reports a background run to the main agent; team.run keeps awaited runs silent.
        meta: { ...(identity ? JSON.parse(JSON.stringify(identity)) : {}), leg },
      });
      return this.adopt(sessionId, scope, run, handle, identity, leg);
    });
  }
  /**
   * Lists the runs that finished before this session was rebuilt from storage, from their stored outcomes. Nothing is
   * reported to the agent again: their completions already reached it.
   */
  async showFinished(sessionId: string): Promise<number> {
    const runs = (await this.service().finished?.()) ?? [];
    for (const run of runs) {
      const identity = storedRunIdentity({ request: run.request, settled: true });
      const status = run.state ?? 'completed';
      const endedAt = run.endedAt ?? run.startedAt ?? Date.now();
      const projection: NativeAsyncJobProjection = {
        runId: run.request.runId,
        agent: run.request.agent,
        ...(run.request.meta?.purpose === 'background-review' ? { purpose: run.request.meta.purpose } : {}),
        ...(identity ? { identity: identity.identity, inline: identity.inline } : {}),
        ...(identity?.agentDescription ? { agentDescription: identity.agentDescription } : {}),
        ...(identity?.agentFilePath ? { agentFilePath: identity.agentFilePath } : {}),
        task: run.request.task,
        cwd: run.request.cwd,
        runtime: 'pi',
        status,
        startedAt: run.startedAt ?? endedAt,
        updatedAt: endedAt,
        ...(run.summary ? { summary: run.summary } : {}),
        ...(run.summary && status !== 'completed' ? { error: run.summary } : {}),
      };
      this.tracker.upsertNative(sessionId, run.request.scope, projection);
      this.projection?.publish(sessionId, projection);
      this.tracker.acknowledgeHandoff(sessionId, run.request.runId);
    }
    return runs.length;
  }

  private async adopt(
    sessionId: string,
    scope: SessionScope,
    request: NativeRunEntry['request'],
    handle: PoChildSessionHandle,
    identity: NativeRunIdentity | undefined,
    leg?: string,
  ): Promise<PoChildSessionHandle> {
    const key = entryKey(sessionId, request.runId);
    // A resumed leg reuses the durable run id. Invalidate any outstanding delivery.
    this.handoffTokens.delete(key);
    if (this.closed) {
      if (identity?.awaited) {
        await handle.stop('The owning Team session closed during child startup.');
        await this.childSessions?.get()?.markReported?.(request.runId);
      } else await handle.dispose();
      throw new Error('The native Team run coordinator closed during child startup.');
    }
    const entry: NativeRunEntry = {
      sessionId,
      scope,
      request,
      ...(identity ? { identity } : {}),
      ...(leg ? { leg } : {}),
      handle,
      terminal: false,
    };
    this.entries.set(key, entry);
    try {
      const unsubscribe = handle.subscribe((event) => this.onEvent(entry, event));
      if (entry.terminal) unsubscribe();
      else entry.unsubscribe = unsubscribe;
      return handle;
    } catch (error) {
      this.entries.delete(key);
      await handle.dispose().catch(() => undefined);
      throw error;
    }
  }

  /** Register before launch, so even a synchronously completed child cannot race the waiter. */
  waitFor(sessionId: string, runId: string): NativeRunWaiter {
    if (this.closed) throw new Error('The native Team run coordinator is closed.');
    const key = entryKey(sessionId, runId);
    if (this.waiters.has(key)) throw new Error(`Native run '${runId}' already has a completion waiter.`);
    const deferred = Deferred.makeUnsafe<NativeRunCompletion>();
    const waiter = (completion: NativeRunCompletion) => {
      Deferred.doneUnsafe(deferred, Exit.succeed(completion));
    };
    this.waiters.set(key, waiter);
    // Keep the waiter outside the plugin invocation: shutdown stops the child, and its completion settles this.
    const result = runTeamEffect(Deferred.await(deferred));
    return {
      result,
      dispose: () => {
        if (this.waiters.get(key) === waiter) this.waiters.delete(key);
      },
    };
  }

  get(sessionId: string, runId: string): PoChildSessionHandle | undefined {
    return this.entries.get(entryKey(sessionId, runId))?.handle;
  }

  /**
   * The newest entries of a run this session's child service stored, from its durable conversation, also once the
   * run finished or the session restarted; undefined for a run it cannot read, such as an external one.
   */
  async readTranscript(sessionId: string, runId: string, limit: number): Promise<readonly unknown[] | undefined> {
    const service = this.service();
    if (!service.readTranscriptPage) return undefined;
    try {
      return (await service.readTranscriptPage(runId, { limit })).entries;
    } catch (error) {
      if (this.entries.has(entryKey(sessionId, runId))) throw error;
      return undefined;
    }
  }

  status(sessionId: string, runId: string): NativeAsyncJobProjection | undefined {
    return this.tracker.getNative(sessionId, runId);
  }

  async reported(runId: string): Promise<PoReportedChildRun | undefined> {
    return this.service().reported?.(runId);
  }

  /** Whether this host can give a finished run new input on its own conversation. */
  canResume(): boolean {
    return !this.closed && typeof this.childSessions?.get()?.resume === 'function';
  }

  async steer(sessionId: string, runId: string, message: PoChildSessionInput, signal?: AbortSignal): Promise<void> {
    const handle = this.get(sessionId, runId);
    if (!handle) throw new Error(`No active native run matches '${runId}'.`);
    await handle.steer(message, signal);
  }

  async stop(sessionId: string, runId: string, reason?: string): Promise<void> {
    const handle = this.get(sessionId, runId);
    if (!handle) throw new Error(`No active native run matches '${runId}'.`);
    await handle.stop(reason);
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closing ??= (async () => {
      const active = [...this.entries.values()];
      // Ordinary runs resume after restart. Awaited children have no durable JS owner and must stop.
      for (const entry of active) {
        if (entry.identity?.awaited) continue;
        entry.unsubscribe?.();
        this.entries.delete(entryKey(entry.sessionId, entry.request.runId));
      }
      const outcomes = await Promise.allSettled(
        active.map(async (entry) => {
          if (entry.identity?.awaited) await entry.handle.stop('The owning Team session is shutting down.');
          else await entry.handle.dispose();
        }),
      );
      while (this.handoffs.size) await Promise.all(this.handoffs);
      const failures = outcomes
        .filter((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected')
        .map((outcome) => outcome.reason);
      if (failures.length) throw new AggregateError(failures, 'Native Team run shutdown failed.');
    })();
    return this.closing;
  }

  private onEvent(entry: NativeRunEntry, event: PoChildSessionEvent): void {
    const key = entryKey(entry.sessionId, entry.request.runId);
    if (entry.terminal || (!this.closed && this.entries.get(key) !== entry)) return;
    entry.startedAt ??= event.timestamp;
    const status = terminalState(event);
    const projection: NativeAsyncJobProjection = {
      runId: event.runId,
      agent: entry.request.agent,
      // Carried on the projection, not merged in by the tracker, because
      // `upsertNative` replaces the record wholesale on every event.
      ...(entry.identity?.purpose ? { purpose: entry.identity.purpose } : {}),
      ...(entry.identity ? { identity: entry.identity.identity, inline: entry.identity.inline } : {}),
      ...(entry.identity?.agentDescription ? { agentDescription: entry.identity.agentDescription } : {}),
      ...(entry.identity?.agentFilePath ? { agentFilePath: entry.identity.agentFilePath } : {}),
      task: entry.request.task,
      cwd: entry.request.cwd,
      runtime: 'pi',
      status: event.state === 'starting' ? 'queued' : event.state === 'running' ? 'running' : event.state,
      startedAt: entry.startedAt,
      updatedAt: event.timestamp,
      ...(event.cost === undefined ? {} : { cost: event.cost }),
      ...(event.tokens === undefined ? {} : { tokens: event.tokens }),
      ...(event.toolCount === undefined ? {} : { toolCount: event.toolCount }),
      ...(event.model === undefined ? {} : { model: event.model }),
      ...(event.thinking === undefined ? {} : { thinking: event.thinking }),
      ...(event.message
        ? { error: status === 'failed' || status === 'stopped' ? event.message : undefined, summary: event.message }
        : {}),
    };
    this.tracker.upsertNative(entry.sessionId, entry.scope, projection);
    this.projection?.publish(entry.sessionId, projection);
    if (!status) return;
    entry.terminal = true;
    entry.unsubscribe?.();
    this.entries.delete(key);
    // Task owns the original leg, even for stored runs predating the silent flag.
    // Release Team's in-memory background item, but only Task may mark the child
    // reported on disk after saving the result. Explicit resumes have a new leg.
    if (entry.identity?.teamTask && !entry.leg && !entry.identity.awaited) {
      this.tracker.acknowledgeHandoff(entry.sessionId, entry.request.runId);
      return;
    }
    const result = {
      runId: entry.request.runId,
      ...(entry.leg ? { leg: entry.leg } : {}),
      agent: entry.request.agent,
      // The completion message is the only thing the model sees when a run
      // ends, so it names the agent the same way every other surface does.
      ...(entry.identity ? { identity: entry.identity.identity, inline: entry.identity.inline } : {}),
      ...(entry.identity?.teamTask ? { teamTask: entry.identity.teamTask } : {}),
      ...(entry.identity?.originModes ? { originModes: [...entry.identity.originModes] } : {}),
      ...(entry.identity?.planFlavor ? { planFlavor: entry.identity.planFlavor } : {}),
      task: entry.request.task,
      cwd: entry.request.cwd,
      runtime: 'pi',
      state: status,
      success: status === 'completed',
      summary:
        event.message ?? (status === 'completed' ? 'Native child run completed.' : `Native child run ${status}.`),
      durationMs: Math.max(
        0,
        event.timestamp - (this.tracker.getNative(entry.sessionId, entry.request.runId)?.startedAt ?? event.timestamp),
      ),
      sessionId: entry.sessionId,
    };
    const silent = entry.identity?.delivery === 'silent' || entry.identity?.awaited;
    const notifier = this.closed ? undefined : this.notifier;
    if (!silent && !notifier) {
      this.tracker.acknowledgeHandoff(entry.sessionId, entry.request.runId);
      return;
    }
    const token = ++this.nextToken;
    this.handoffTokens.set(key, token);
    const waiter = silent ? this.waiters.get(key) : undefined;
    const finish = async (): Promise<void> => {
      let completion: NativeRunCompletion = {
        runId: entry.request.runId,
        status,
        output: status === 'completed' ? (event.message ?? '') : '',
        ...(status === 'completed' ? {} : { error: event.message ?? `Native child run ${status}.` }),
      };
      try {
        if (!silent && !(await notifier?.deliver(result))) throw new Error('Delivery declined');
        await this.serializeWrite(key, async () => {
          if (this.handoffTokens.get(key) !== token) return;
          await this.childSessions?.get()?.markReported?.(entry.request.runId);
        });
      } catch (error) {
        if (silent) {
          completion = {
            ...completion,
            status: 'failed',
            error: `Could not acknowledge child completion: ${error instanceof Error ? error.message : String(error)}`,
          };
        } else {
          void this.invocation?.runExit(
            Effect.logWarning(
              `Subagent run ${entry.request.runId.slice(0, 128)} was not reported. Leaving it for recovery.`,
            ),
          );
        }
      } finally {
        if (this.handoffTokens.get(key) === token) {
          this.handoffTokens.delete(key);
          this.tracker.acknowledgeHandoff(entry.sessionId, entry.request.runId);
          if (waiter && this.waiters.get(key) === waiter) {
            this.waiters.delete(key);
            waiter(completion);
          }
        }
      }
    };
    // Delivery can synchronously call close(). Register before invoking it.
    const done = Deferred.makeUnsafe<void>();
    // Keep the shutdown drain barrier outside the plugin invocation so close() can settle during reload.
    const handoff = runTeamEffect(Deferred.await(done));
    this.handoffs.add(handoff);
    void finish().finally(() => {
      this.handoffs.delete(handoff);
      Deferred.doneUnsafe(done, Exit.void);
    });
  }
}
