import type { ConversationId, EntryId } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { Effect } from 'effect';

import {
  createPoChildSessionService,
  type PoChildSessionRequest,
  type PoChildSessionRuntime,
  type PoChildSessionService,
  type PoChildSessionServiceProvider,
  type PoChildThread,
  type PoStoredChildRun,
} from '../../../exports/childSession';
import { createAgentSessionRuntime } from '../../../server/agentSessionRuntime';
import type { DirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import {
  abandonSubagent,
  createSubagentConversation,
  markSubagentReported,
  readSubagents,
  reopenSubagent,
} from '../../../services/durableSubagents';
import { runWithHostTelemetry } from '../../../services/hostTelemetry';
import { runCleanups } from '../../../services/pluginLifecycle';
import type { DirectHarnessLaneOptions } from '../../../types/server/directHarnessRuntime';
import { resolveChildAgentSpec } from './agentSpec';
import { createChildRunSupervisor } from './childRunSupervisor';
import { bindChildHooks } from './headlessChildHooks';
import {
  parseChildModelReference,
  childTranscriptReader,
  storedChildAnswer,
  storedTranscriptReader,
  childRuntime,
} from './headlessChildRuntime';
import {
  type DirectHarnessTool,
  type HeadlessChildSessionServiceOptions,
  installIntercom,
  composeDirectHarnessRequestOptions,
  bindChildMcpCatalog,
  storedRequest,
} from './headlessChildTools';
import { createRemoteChildren } from './remoteChild';
export {
  type ParsedChildModel,
  parseChildModelReference,
  childInputMessage,
  childRuntimeMethods,
  childTranscriptReader,
} from './headlessChildRuntime';
export {
  type ChildHookRuntime,
  bindChildHooks,
  createPoChildSessionHookRegistry,
  composeChildSessionHooks,
} from './headlessChildHooks';
export {
  type DirectHarnessTool,
  type HeadlessChildSessionServiceOptions,
  type PoChildParentTools,
  composeDirectHarnessRequestOptions,
  bindChildMcpCatalog,
  storedRequest,
} from './headlessChildTools';

export interface HeadlessChildSessionService extends PoChildSessionService {
  readonly remote?: ReturnType<typeof createRemoteChildren>;
  readonly harnessSessionId: string;
  /** Read a delegated lane without attaching it, replaying its prompt or exposing a transcript. */
  delegatedRun(
    runId: string,
    parentSessionId: string,
    key: { delegationId: string; parentGeneration: number },
  ): Promise<
    | {
        state: 'running' | 'completed' | 'failed' | 'stopped';
        answer?: string;
      }
    | undefined
  >;
  thread(runId: string): PoChildThread | undefined;
  /** Calls `ready` once when the run's thread is added or the service closes; undefined once closed. */
  watchThread(runId: string, ready: () => void): (() => void) | undefined;
  /** Number of child turn fibers currently supervised in the FiberMap. */
  activeCount(): number;
}

export interface HeadlessChildSessionServiceProvider extends PoChildSessionServiceProvider {
  get(): HeadlessChildSessionService;
  close(): Promise<void>;
}

/**
 * Children are task-owned conversations of the parent's Harness, each run as one more lane. A run's conversation,
 * anchor and request are stored, so after a restart the child resumes with the Harness and `restore` re-attaches it.
 */
export function createHeadlessChildSessionService(
  options: HeadlessChildSessionServiceOptions,
): HeadlessChildSessionService {
  const parent = options.runtime;
  const context = BACKGROUND_CONTEXT;
  let turns: ReturnType<typeof createChildRunSupervisor> | undefined;
  let closed = false;
  type ThreadSource = number | NonNullable<PoChildSessionRuntime['readTranscriptPage']>;
  const threads = new Map<string, ThreadSource>();
  const threadWaiters = new Map<string, Set<() => void>>();
  const wakeThread = (runId: string) => {
    const waiting = threadWaiters.get(runId);
    threadWaiters.delete(runId);
    for (const ready of waiting ?? []) {
      try {
        ready();
      } catch (error) {
        if (options.warnChild) options.warnChild('[po-subagent] Thread readiness listener failed:', error);
        else
          runWithHostTelemetry(undefined, Effect.logWarning('[po-subagent] Thread readiness listener failed:', error));
      }
    }
  };
  const addThread = (runId: string, source: ThreadSource) => {
    threads.set(runId, source);
    wakeThread(runId);
  };
  // Journals resolve synchronously, including a direct page read without a prior subscription. Discover IDs only.
  void readSubagents(parent.harness, context).then(
    (runs) => {
      if (closed) return;
      for (const [id, run] of Object.entries(runs)) if (!threads.has(id)) addThread(id, run.conversationId);
    },
    // A failed discovery leaves the lookup on read.
    () => undefined,
  );
  const readerOf = (runId: string) => {
    const source = threads.get(runId);
    if (typeof source !== 'number') return source;
    // A historical reader may capture a conversation. Keep it with the caller,
    // not on the parent after a card scrolls out of view.
    return storedTranscriptReader(parent.harness, source, runId);
  };
  // A reported run never runs again, so its lane's tools, prompt and hooks leave the shared registry and state is parked.
  const report = async (runId: string, outcome?: Parameters<typeof markSubagentReported>[3]) => {
    const conversationId = await markSubagentReported(parent.harness, runId, context, outcome);
    const liveState = turns?.state(runId);
    turns?.releaseState(runId);
    if (liveState) await liveState.dispose();
    if (conversationId !== undefined) parent.closeLane(conversationId);
  };
  const service = createPoChildSessionService(
    async (rawRequest: PoChildSessionRequest, signal): Promise<PoChildSessionRuntime> => {
      signal?.throwIfAborted();
      const existing = (await readSubagents(parent.harness, context))[rawRequest.runId];
      // A resume gives a reported run its next input on the same conversation; anything else must be new or stored.
      const resuming = rawRequest.source.kind === 'resume';
      if (existing?.reported && !resuming) throw new Error(`Child run '${rawRequest.runId}' has already finished.`);
      const restoring = existing !== undefined && !resuming;
      if (restoring) {
        // Revalidate the current input, not the restore list's possibly stale settled flag.
        const id = existing.conversationId as ConversationId;
        const receipt = await parent.harness.commit(
          (tx) => tx.submissionByRequest(id, existing.inputRequestId),
          context,
        );
        if (receipt?.type === 'input' && (receipt.status === 'done' || receipt.status === 'unanswered')) {
          addThread(rawRequest.runId, id);
          const controller = new AbortController();
          return {
            sessionId: rawRequest.runId,
            async prompt() {
              if (receipt.status === 'unanswered' && receipt.reason === 'aborted')
                throw Object.assign(new Error('The prompt was stopped before it was answered'), { name: 'AbortError' });
              if (receipt.entry === undefined) return;
              return storedChildAnswer(parent.harness, id, receipt.entry, controller.signal);
            },
            async steer() {
              throw new Error('A settled child cannot be steered.');
            },
            async abort() {
              controller.abort();
            },
            async dispose() {
              controller.abort();
              rawRequest.intercom?.dispose?.();
            },
          };
        }
      }
      // Journal discovery and settled recovery do not need an Effect scope or a turn semaphore.
      if (closed) throw new Error('The Po child-session service is closed.');
      const supervisor = (turns ??= createChildRunSupervisor({
        ...(options.turnSemaphore === undefined ? {} : { semaphore: options.turnSemaphore }),
        ...(options.drainTimeoutMs === undefined ? {} : { drainTimeoutMs: options.drainTimeoutMs }),
      }));
      const request = await resolveChildAgentSpec(rawRequest, options.agentSpecResolver);
      const parentTools = options.parentTools?.();
      // A restored child may resume before the parent's MCP catalog returns; its tools follow the catalog.
      const directRequestOptions = composeDirectHarnessRequestOptions(
        request,
        options.mcpTool,
        !restoring,
        parentTools,
        {
          fs: options.fs,
          ...(options.path === undefined ? {} : { path: options.path }),
          ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
          context,
        },
      );
      const laneRequest = directRequestOptions.codeModeOperations
        ? { ...request, requireCodeMode: true, codeModeOperations: directRequestOptions.codeModeOperations }
        : request;
      const persisted = storedRequest(laneRequest);
      const requestedModel = parseChildModelReference(request.model);
      const thinking = request.thinking ?? requestedModel?.thinking;
      let forkAt: EntryId | undefined;
      if (!restoring && request.source.kind === 'fork') {
        const entryId =
          request.source.entryId ??
          (await parent.scanEntries({ order: 'descending' }, 1, undefined, context)).items[0]?.id;
        // A multi-message entry projects its later messages as `<entry id>:<position>`; fork at the entry itself.
        const durableId = entryId === undefined ? Number.NaN : Number(String(entryId).split(':', 1)[0]);
        if (!Number.isSafeInteger(durableId)) throw new Error('The parent session has no history to fork.');
        forkAt = durableId as EntryId;
      }
      const { conversation, stored } = resuming
        ? {
            stored: await reopenSubagent(parent.harness, request.runId, persisted, context),
            conversation: existing
              ? await parent.harness.conversation(existing.conversationId as ConversationId, context)
              : undefined,
          }
        : existing
          ? {
              conversation: await parent.harness.conversation(existing.conversationId as ConversationId, context),
              stored: existing,
            }
          : await createSubagentConversation(
              parent.harness,
              parent.lane,
              { runId: request.runId, request: persisted, ...(forkAt === undefined ? {} : { forkAt }) },
              context,
            );
      if (!conversation) throw new Error(`Child run '${request.runId}' has no conversation.`);

      let runtime: DirectHarnessRuntime | undefined;
      let startupSignal = signal;
      let disposed = false;
      let child: PoChildSessionRuntime | undefined;
      let hooks: ReturnType<typeof bindChildHooks> | undefined;
      // Bound on first use when restoring: a child may resume before the parent's hooks are ready, and a tool
      // call then fails closed until they are.
      const boundHooks = () => {
        if (disposed) return undefined;
        return (hooks ??= bindChildHooks(request, options.hooks?.(), () => runtime, startupSignal));
      };
      try {
        if (!restoring) boundHooks();
        const laneOptions: DirectHarnessLaneOptions = {
          sessionId: request.runId,
          cwd: request.cwd || options.cwd,
          ...(requestedModel ? { model: requestedModel.model } : {}),
          ...(thinking === undefined ? {} : { thinkingLevel: thinking as never }),
          ...directRequestOptions,
          beforeTool: (event, toolContext) => boundHooks()?.binding?.beforeTool(event, toolContext),
          afterTool: (event, toolContext) => boundHooks()?.binding?.afterTool(event, toolContext),
        };
        runtime = await parent.openLane(conversation, laneOptions);
        await installIntercom(
          runtime,
          request.intercom,
          (laneOptions.tools ?? []) as DirectHarnessTool[],
          stored.inputRequestId,
        );
        const releaseMcp = bindChildMcpCatalog(runtime, laneRequest, options, laneOptions.tools ?? []);
        const state = createAgentSessionRuntime({
          runtime,
          sessionId: runtime.sessionId,
          sessionName: runtime.sessionId,
          cwd: '',
        });
        supervisor.trackState(request.runId, state);
        const readPage = childTranscriptReader(parent.harness, conversation, runtime.sessionId);
        addThread(request.runId, readPage);
        const disposeRuntime = async () => {
          if (disposed) return;
          disposed = true;
          if (threads.get(request.runId) === readPage) threads.set(request.runId, conversation.id);
          try {
            releaseMcp();
          } finally {
            try {
              supervisor.releaseState(request.runId, state);
              await state.dispose();
            } finally {
              await hooks?.dispose();
            }
          }
        };
        const baseRuntime = childRuntime(runtime, stored.inputRequestId, readPage, request.intercom, disposeRuntime);
        child = {
          ...baseRuntime,
          async dispose() {
            try {
              await baseRuntime.dispose();
            } finally {
              // Delivery can lag settlement. Drop this lane's tools and hooks now, not at acknowledgement.
              // A shutdown detach is not a settled turn; the parent owns teardown in that case.
              if (!closed) parent.closeLane(conversation.id);
            }
          },
          prompt: (task) =>
            supervisor.run({
              runId: request.runId,
              openLane: async () => runtime!,
              // The supervisor's signal fires only on close, which detaches the turn so a restart resumes it; an
              // explicit stop aborts the lane through the handle instead.
              runTurn: async () => baseRuntime.prompt(task),
              closeLane: async () => undefined,
            }),
        };
        startupSignal?.throwIfAborted();
        startupSignal = undefined;
        hooks?.detachStartupSignal();
        return child;
      } catch (error) {
        if (!child) disposed = true;
        const failures: unknown[] = [error];
        for (const cleanup of [
          ...(child
            ? [child.dispose.bind(child)]
            : [() => hooks?.dispose(), () => runtime?.dispose(), () => request.intercom?.dispose?.()]),
          // A child that never started is finished: nothing re-attaches it after a restart.
          () => (restoring ? undefined : report(request.runId, { state: 'failed' })),
        ]) {
          try {
            await cleanup();
          } catch (cleanupError) {
            failures.push(cleanupError);
          }
        }
        if (failures.length > 1) throw new AggregateError(failures, 'Headless child startup cleanup failed');
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      }
    },
    {
      now: options.now ?? Date.now,
      ...(options.warnChild ? { warnChild: options.warnChild } : {}),
      async transcriptReader(runId) {
        if (!threads.has(runId)) {
          const run = (await readSubagents(parent.harness, context))[runId];
          if (run && !closed && !threads.has(runId)) addThread(runId, run.conversationId);
        }
        return readerOf(runId);
      },
      store: {
        async request(runId) {
          // Harness snapshots are already keyed by run ID. The lane checks the current input receipt on prompt.
          const run = (await readSubagents(parent.harness, context))[runId];
          return run && !run.reported && run.request
            ? (run.request as unknown as PoStoredChildRun['request'])
            : undefined;
        },
        async stored(): Promise<PoStoredChildRun[]> {
          const runs: PoStoredChildRun[] = [];
          for (const run of Object.values(await readSubagents(parent.harness, context))) {
            if (run.reported || !run.request) continue;
            const receipt = await parent.harness.commit(
              (tx) => tx.submissionByRequest(run.conversationId as ConversationId, run.inputRequestId),
              context,
            );
            runs.push({
              request: run.request as unknown as PoStoredChildRun['request'],
              settled: receipt?.status === 'done' || receipt?.status === 'unanswered',
            });
          }
          return runs;
        },
        markReported: report,
        async resumable(runId) {
          const run = (await readSubagents(parent.harness, context))[runId];
          return run?.reported && run.request ? (run.request as unknown as PoStoredChildRun['request']) : undefined;
        },
      },
    },
  );
  return {
    ...service,
    ...(options.remoteChild ? { remote: createRemoteChildren(options.remoteChild, { isClosed: () => closed }) } : {}),
    harnessSessionId: parent.sessionId,
    async delegatedRun(runId, parentSessionId, key) {
      const run = (await readSubagents(parent.harness, context))[runId];
      const meta = run?.request?.meta;
      if (
        !run ||
        !meta ||
        typeof meta !== 'object' ||
        Array.isArray(meta) ||
        meta.delegationId !== key.delegationId ||
        meta.parentGeneration !== key.parentGeneration ||
        run.request?.parentSessionId !== parentSessionId ||
        run.request.agent !== 'remote-child' ||
        run.request.runId !== runId ||
        closed
      )
        return undefined;
      const id = run.conversationId as ConversationId;
      const receipt = await parent.harness.commit((tx) => tx.submissionByRequest(id, run.inputRequestId), context);
      if (run.state === 'failed' || run.state === 'stopped') return { state: run.state };
      if (receipt?.type === 'input') {
        if (receipt.status === 'unanswered') return { state: receipt.reason === 'aborted' ? 'stopped' : 'failed' };
        if (receipt.status === 'done') {
          const answer =
            receipt.entry === undefined
              ? undefined
              : await storedChildAnswer(parent.harness, id, receipt.entry, new AbortController().signal);
          return { state: 'completed', ...(answer ? { answer } : {}) };
        }
      }
      return { state: run.reported ? 'failed' : 'running' };
    },
    async abandon(runId) {
      const conversationId = await abandonSubagent(parent.harness, runId, context);
      const liveState = turns?.state(runId);
      turns?.releaseState(runId);
      if (liveState) await liveState.dispose();
      if (conversationId !== undefined) parent.closeLane(conversationId);
    },
    async reported(runId) {
      const run = (await readSubagents(parent.harness, context))[runId];
      if (!run?.reported) return undefined;
      return {
        ...(run.agent === undefined ? {} : { agent: run.agent }),
        ...(run.task === undefined ? {} : { task: run.task }),
        ...(run.state === undefined ? {} : { state: run.state }),
        // Only the purpose survives when the resume request is discarded.
        ...(run.request?.meta
          ? { meta: run.request.meta as PoStoredChildRun['request']['meta'] }
          : run.purpose
            ? { meta: { purpose: run.purpose } }
            : {}),
      };
    },
    thread(runId) {
      const reader = readerOf(runId);
      if (!reader) return undefined;
      const state = turns?.state(runId)?.state;
      return { ...(state ? { state } : {}), readTranscriptPage: reader };
    },
    watchThread(runId, ready) {
      if (closed) return undefined;
      const waiting = threadWaiters.get(runId) ?? new Set();
      threadWaiters.set(runId, waiting.add(ready));
      return () => {
        waiting.delete(ready);
        if (waiting.size === 0 && threadWaiters.get(runId) === waiting) threadWaiters.delete(runId);
      };
    },
    activeCount: () => turns?.activeCount() ?? 0,
    async close() {
      await runCleanups(
        [
          () => service.close(),
          async () => {
            closed = true;
            await turns?.close();
          },
          () => {
            threads.clear();
            // Waiting journals fall back to polling even when child disposal failed.
            for (const runId of threadWaiters.keys()) wakeThread(runId);
          },
        ],
        'Child session provider did not close cleanly',
      );
    },
  };
}

export function createHeadlessChildSessionServiceProvider(
  options: HeadlessChildSessionServiceOptions,
): HeadlessChildSessionServiceProvider {
  const service = createHeadlessChildSessionService(options);
  return {
    get: () => service,
    close: () => service.close(),
  };
}

export type { DirectHarnessRuntime, DirectHarnessRuntimeOptions } from '../../../server/directHarnessRuntime';
export type { DirectHarnessModel } from '../../../types/server/directHarnessRuntime';
