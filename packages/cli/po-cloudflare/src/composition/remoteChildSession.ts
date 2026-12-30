import {
  childRuntimeMethods,
  childTranscriptReader,
  composeDirectHarnessRequestOptions,
  createAgentSessionRuntime,
  parseChildModelReference,
  promptForAssistantText,
  runAtBoundary,
  safeModelErrorMessage,
  storedRequest,
  toolExecutor,
  type AgentMessage,
  type DirectHarnessRuntime,
  type HeadlessChildSessionServiceOptions,
  type HeadlessChildSessionServiceProvider,
} from '@agimon-ai/po-core/childRuntime';
import {
  createPoChildSessionService,
  type PoChildSessionConfig,
  type PoChildSessionRuntime,
  type PoChildSessionToolResult,
  type PoChildSessionUsage,
  type PoStoredChildRun,
} from '@agimon-ai/po-core/childSession';
import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { HumanActor } from '@agimon-ai/po-core/serverPlugin';
import {
  createLiveValue,
  type JsonValue,
  type PoMutableLive,
  type SessionServiceState,
} from '@agimon-ai/po-core/sessionProtocol';

import { defaultEdgeLogger } from './edgeLogger';
import type {
  RemoteChild,
  RemoteChildConnector,
  RemoteChildEvent,
  RemoteChildInit,
  RemoteChildParentLink,
  RemoteChildRecord,
  RemoteChildToolDeclaration,
} from './remoteChildSessionTypes';

/** A fork's context crosses as one message; past this it fails, and a fresh child still works. */
const MAX_FORK_HISTORY_CHARS = 24 * 1024 * 1024;
/** A finished run's stored answer is for listing it again, not for reading it in full: its transcript has that. */
const MAX_REPORTED_MESSAGE_SAFETY_CHARS = 2_000;
/** ponytail: a reopened session lists only its newest finished runs. Page the records if a session needs more. */
const MAX_FINISHED_RUNS = 50;

type ParentToolBody = (
  toolCallId: string,
  params: JsonValue,
  update: (result: PoChildSessionToolResult) => void,
) => Promise<PoChildSessionToolResult>;

function subscribe<T>(listeners: Set<(value: T) => void>, listener: (value: T) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Best-effort observation failures: the run itself continues, so these are logged, not rethrown. */
function warnDropped(what: string, error: unknown): void {
  defaultEdgeLogger.warn(`[po-subagent] Dropped ${what}: ${error instanceof Error ? error.message : String(error)}`);
}

/**
 * The parent's context as a fork's starting history. A tool call still waiting on its result, such as the one that
 * starts this run, is dropped: a provider refuses a call without a result.
 */
export function forkHistory(messages: readonly AgentMessage[]): JsonValue[] {
  const answered = new Set(
    messages.flatMap((message) =>
      message.role === 'toolResult' ? [(message as { toolCallId: string }).toolCallId] : [],
    ),
  );
  const history = messages.flatMap((message): AgentMessage[] => {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return [message];
    const content = (message.content as { type: string; id?: string }[]).filter(
      (part) => part.type !== 'toolCall' || (part.id !== undefined && answered.has(part.id)),
    );
    return content.length === 0 ? [] : [{ ...message, content } as AgentMessage];
  });
  const json = JSON.stringify(history);
  if (json.length > MAX_FORK_HISTORY_CHARS)
    throw new Error('The parent context is too large to fork. Start the subagent with fresh context.');
  return JSON.parse(json) as JsonValue[];
}

/** Children run in remote sessions; the parent owns run records and parent-bound tools such as intercom. */
export function createRemoteChildSessionServiceProvider(
  options: HeadlessChildSessionServiceOptions,
  connector: RemoteChildConnector,
): HeadlessChildSessionServiceProvider {
  const known = new Set<string>();
  const threadWaiters = new Map<string, Set<() => void>>();
  let closed = false;
  let storeReadable = false;
  let loadingRecords: Promise<readonly RemoteChildRecord[]> | undefined;
  const wakeThread = (runId: string) => {
    const waiting = threadWaiters.get(runId);
    threadWaiters.delete(runId);
    for (const ready of waiting ?? []) {
      try {
        ready();
      } catch (error) {
        warnDropped('thread readiness listener', error);
      }
    }
  };
  const addKnown = (runId: string) => {
    known.add(runId);
    wakeThread(runId);
  };
  // Each open run's live state as its child last reported it: what a thread view follows while the run works.
  const states = new Map<string, PoMutableLive<SessionServiceState>>();
  const records = (): Promise<readonly RemoteChildRecord[]> => {
    loadingRecords ??= connector.store.list().then(
      (list) => {
        storeReadable = true;
        loadingRecords = undefined;
        for (const record of list) addKnown(record.request.runId);
        return list;
      },
      (error: unknown) => {
        storeReadable = false;
        loadingRecords = undefined;
        for (const runId of threadWaiters.keys()) wakeThread(runId);
        throw error instanceof Error ? error : new Error('Child run store read failed', { cause: error });
      },
    );
    return loadingRecords;
  };
  const recordOf = async (runId: string) => (await records()).find((record) => record.request.runId === runId);
  // Failed discovery falls back to the journal poll, which retries the store read.
  void records().catch((error: unknown) => warnDropped('child run store read', error));

  const service = createPoChildSessionService(
    async (request, signal): Promise<PoChildSessionRuntime> => {
      signal?.throwIfAborted();
      const existing = await recordOf(request.runId);
      if (existing?.reported) throw new Error(`Child run '${request.runId}' has already finished.`);
      const restoring = existing !== undefined;
      // Carry operation grants separately from the child's model-facing names.
      const policy = composeDirectHarnessRequestOptions(request, options.mcpTool, !restoring, options.parentTools?.());
      const requested = parseChildModelReference(request.model);
      const inherited = requested
        ? undefined
        : ((await options.runtime.readState()).model as { provider?: unknown; id?: unknown } | undefined);
      const model = requested
        ? { provider: requested.model.provider, id: requested.model.id }
        : typeof inherited?.provider === 'string' && typeof inherited.id === 'string'
          ? { provider: inherited.provider, id: inherited.id }
          : undefined;
      const thinking = request.thinking ?? requested?.thinking;
      // ponytail: a fork starts from the parent's current context, not from `source.entryId`; Team captures the newest
      // entry at spawn, which is the same point. Map the entry to its context to fork from an older one.
      const history =
        !restoring && request.source.kind === 'fork'
          ? forkHistory(await options.runtime.getContextMessages())
          : undefined;

      let child: RemoteChild | undefined;
      const remote = () => {
        if (!child) throw new Error(`Child run '${request.runId}' is not running.`);
        return child;
      };
      const usage = new Set<(usage: PoChildSessionUsage) => void>();
      const configs = new Set<(config: PoChildSessionConfig) => void>();
      const toolStarts = new Set<(toolCallId: string) => void>();
      let config: PoChildSessionConfig = {};
      // Present from the run's first moment, so a thread opened before the child reports still follows it.
      const state = createLiveValue<SessionServiceState>({
        snapshot: { fastMode: false, locked: false },
        presentation: { revision: 0, dropped: 0, events: [], projections: [] },
      });
      const forgetState = () => {
        if (states.get(request.runId) === state) states.delete(request.runId);
      };
      const runtime: PoChildSessionRuntime = {
        sessionId: request.runId,
        prompt: (task) => remote().prompt(task),
        steer: (message) => remote().steer(message, 'steer'),
        followUp: (message) => remote().steer(message, 'followUp'),
        abort: () => remote().abort(),
        onUsage: (listener) => subscribe(usage, listener),
        onConfig: (listener) => {
          if (Object.keys(config).length > 0) listener(config);
          return subscribe(configs, listener);
        },
        onToolStart: (listener) => subscribe(toolStarts, listener),
        readTranscriptPage: (page) => connector.attach(request.runId).readTranscriptPage(page),
        dispose: async () => {
          try {
            await child?.release();
          } finally {
            forgetState();
            request.intercom?.dispose?.();
          }
        },
      };

      const parentTools: RemoteChildToolDeclaration[] = [];
      const bodies = new Map<string, ParentToolBody>();
      if (request.intercom) {
        const tool = request.intercom.bindRuntime(runtime);
        parentTools.push({
          name: tool.name,
          description: tool.description,
          parameters: JSON.parse(JSON.stringify(tool.parameters)) as JsonValue,
        });
        bodies.set(tool.name, (toolCallId, params, update) => tool.execute(toolCallId, params, undefined, update));
      }
      // The child's durable loop resends a call it lost the answer to; the receipt settles it from the first run.
      const executor = toolExecutor({
        readSurface: () => ({ revision: 0, tools: parentTools }),
        invokeTool: ({ callId, name, arguments: params, onUpdate }) =>
          bodies.get(name)!(callId ?? '', params as JsonValue, (partial) => onUpdate?.(partial)),
      });
      const link: RemoteChildParentLink = {
        async allowsOperation(name) {
          if (!policy.codeModeOperations?.includes(name)) return false;
          const parent = options.parentTools?.();
          return (
            parent?.codeMode?.bounded === true &&
            parent.codeMode.operations.includes(name) &&
            parent.allows(name) &&
            ['exec', 'discover'].every((key) => parent.allows(key) && parent.tools.some((tool) => tool.name === key))
          );
        },
        async allowsMember(fullName) {
          // An offered entry is a namespace (`design`) or a dotted member (`design.metadata`).
          const offered = policy.codeModeMembers ?? [];
          if (!offered.some((entry) => fullName === entry || fullName.startsWith(`${entry}.`))) return false;
          const parent = options.parentTools?.();
          return (
            parent?.codeMode?.bounded === true &&
            ['exec', 'discover'].every((key) => parent.allows(key) && parent.tools.some((tool) => tool.name === key)) &&
            parent.childAllowsMember?.(fullName) === true
          );
        },
        executeTool: (name, toolCallId, params, update) =>
          runAtBoundary(
            executor.execute(
              {
                conversationId: request.runId,
                callId: toolCallId,
                name,
                revision: 0,
                arguments: params as Record<string, JsonValue>,
              },
              (partial) => update(partial as PoChildSessionToolResult),
            ),
          ) as Promise<PoChildSessionToolResult>,
        hold: async () => (await request.intercom?.hold?.()) ?? false,
        async event(event: RemoteChildEvent) {
          if (event.type === 'usage') for (const listener of usage) listener(event.usage);
          else if (event.type === 'tool_start') for (const listener of toolStarts) listener(event.toolCallId);
          else if (event.type === 'state') state.replace(event.state);
          else {
            config = { ...config, ...event.config };
            for (const listener of configs) listener(config);
          }
        },
      };
      const init: RemoteChildInit = {
        runId: request.runId,
        parentSessionId: request.parentSessionId,
        agent: request.agent,
        cwd: request.cwd || options.cwd,
        ...(model ? { model } : {}),
        ...(thinking === undefined ? {} : { thinking }),
        ...(request.preset === undefined ? {} : { preset: request.preset }),
        ...(request.mode === undefined ? {} : { mode: request.mode }),
        ...(request.plugins === undefined ? {} : { plugins: request.plugins }),
        ...(request.profile === undefined ? {} : { profile: request.profile }),
        ...(request.systemPrompt === undefined ? {} : { systemPrompt: request.systemPrompt }),
        ...(request.systemPromptMode === undefined ? {} : { systemPromptMode: request.systemPromptMode }),
        ...(policy.codeModeOperations ? { codeModeOperations: policy.codeModeOperations } : {}),
        ...(policy.codeModeMembers?.length ? { codeModeMembers: policy.codeModeMembers } : {}),
        ...(policy.codeModeEffects ? { effects: policy.codeModeEffects } : {}),
        allowedTools: [...(policy.activeToolNames ?? []), ...parentTools.map((tool) => tool.name)],
        parentTools,
        intercom: request.intercom !== undefined,
        ...(history ? { history } : {}),
      };
      states.set(request.runId, state);
      try {
        if (!restoring) {
          // Recorded first, so a parent that restarts mid-start still finds the run.
          await connector.store.save({
            request: storedRequest(
              policy.codeModeOperations
                ? { ...request, requireCodeMode: true, codeModeOperations: policy.codeModeOperations }
                : request,
            ) as unknown as PoStoredChildRun['request'],
            startedAt: (options.now ?? Date.now)(),
          });
          addKnown(request.runId);
        }
        signal?.throwIfAborted();
        child = await connector.start(init, link, signal);
        return runtime;
      } catch (error) {
        forgetState();
        const failures: unknown[] = [error];
        for (const cleanup of [
          () => request.intercom?.dispose?.(),
          // A child that never started is finished: nothing re-attaches it after a restart.
          () => (restoring ? undefined : report(request.runId, { state: 'failed' })),
        ]) {
          try {
            await cleanup();
          } catch (cleanupError) {
            failures.push(cleanupError);
          }
        }
        if (failures.length > 1) throw new AggregateError(failures, 'Remote child startup cleanup failed');
        throw error instanceof Error ? error : new Error('Remote child startup failed', { cause: error });
      }
    },
    {
      now: options.now ?? Date.now,
      store: {
        async stored() {
          return (await records())
            .filter((record) => !record.reported)
            .map((record) => ({ request: record.request, settled: false }));
        },
        markReported: (runId, outcome) => report(runId, outcome ?? {}),
      },
    },
  );

  async function report(runId: string, outcome: NonNullable<RemoteChildRecord['reported']>): Promise<void> {
    const record = await recordOf(runId);
    if (!record || record.reported) return;
    const message = outcome.message?.slice(0, MAX_REPORTED_MESSAGE_SAFETY_CHARS);
    await connector.store.save({
      ...record,
      reported: {
        ...(outcome.state === undefined ? {} : { state: outcome.state }),
        ...(message ? { message } : {}),
        endedAt: outcome.endedAt ?? (options.now ?? Date.now)(),
      },
    });
  }

  const readPage = (runId: string) => (request: Parameters<RemoteChild['readTranscriptPage']>[0]) =>
    connector.attach(runId).readTranscriptPage(request);
  const children: ReturnType<HeadlessChildSessionServiceProvider['get']> = {
    ...service,
    harnessSessionId: options.runtime.sessionId,
    async delegatedRun(runId, parentSessionId, key) {
      if (closed) return undefined;
      const record = await recordOf(runId);
      if (
        closed ||
        !record ||
        record.request.agent !== 'remote-child' ||
        record.request.parentSessionId !== parentSessionId ||
        record.request.meta?.delegationId !== key.delegationId ||
        record.request.meta?.parentGeneration !== key.parentGeneration
      )
        return undefined;
      // The parent journal owns settlement. Never attach a child, replay a prompt or export a failure message.
      const outcome = record.reported;
      if (!outcome) return { state: 'running' };
      if (outcome.state === 'completed' && outcome.message) return { state: outcome.state, answer: outcome.message };
      return { state: outcome.state ?? 'failed' };
    },
    async readTranscriptPage(runId: string, request: Parameters<RemoteChild['readTranscriptPage']>[0]) {
      if (!known.has(runId) && !(await recordOf(runId)))
        throw new Error(`Child run '${runId}' has no readable transcript.`);
      return readPage(runId)(request);
    },
    async abandon(runId: string) {
      await report(runId, { state: 'stopped' });
      // An expired child has nothing left to stop.
      await connector
        .attach(runId)
        .abort()
        .catch((error: unknown) => warnDropped(`abort of child run '${runId}'`, error));
    },
    async reported(runId: string) {
      const record = await recordOf(runId);
      if (!record?.reported) return undefined;
      return {
        agent: record.request.agent,
        task: record.request.task,
        ...(record.reported.state === undefined ? {} : { state: record.reported.state }),
      };
    },
    async finished() {
      return (await records())
        .filter((record) => record.reported)
        .toSorted((left, right) => (left.reported?.endedAt ?? 0) - (right.reported?.endedAt ?? 0))
        .slice(-MAX_FINISHED_RUNS)
        .map((record) => ({
          request: record.request,
          ...(record.reported?.state === undefined ? {} : { state: record.reported.state }),
          ...(record.reported?.message === undefined ? {} : { summary: record.reported.message }),
          ...(record.startedAt === undefined ? {} : { startedAt: record.startedAt }),
          ...(record.reported?.endedAt === undefined ? {} : { endedAt: record.reported.endedAt }),
        }));
    },
    activeCount: () => states.size,
    thread(runId: string) {
      if (!known.has(runId)) {
        if (!closed && !storeReadable)
          void records().catch((error: unknown) => warnDropped('child run store read', error));
        return undefined;
      }
      const state = states.get(runId);
      return { ...(state ? { state } : {}), readTranscriptPage: readPage(runId) };
    },
    watchThread(runId: string, ready: () => void) {
      if (closed || !storeReadable) return undefined;
      const waiting = threadWaiters.get(runId) ?? new Set();
      threadWaiters.set(runId, waiting.add(ready));
      return () => {
        waiting.delete(ready);
        if (waiting.size === 0 && threadWaiters.get(runId) === waiting) threadWaiters.delete(runId);
      };
    },
  };
  return {
    get: () => children,
    async close() {
      closed = true;
      try {
        await service.close();
      } finally {
        for (const runId of threadWaiters.keys()) wakeThread(runId);
      }
    },
  };
}

/** The tools whose bodies stay with the parent, for the child's session to offer under the same names. */
export function remoteChildTools(
  init: RemoteChildInit,
  link: () => RemoteChildParentLink | undefined,
): PoHeadlessTool[] {
  return init.parentTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as never,
    async execute(toolCallId, params, signal, onUpdate) {
      signal?.throwIfAborted();
      const parent = link();
      if (!parent) throw new Error('The parent session is not connected.');
      const result = await parent.executeTool(tool.name, toolCallId, params as JsonValue, (partial) =>
        onUpdate?.(partial as never),
      );
      return result as never;
    },
  }));
}

export interface RemoteChildLaneOptions {
  readonly init: RemoteChildInit;
  /** The parent's current link. Without one the lane still reads its transcript, but parent tools and `hold` fail. */
  readonly link: () => RemoteChildParentLink | undefined;
  /** Write a fork's history first: only on the run's first start, never on a reopen. */
  readonly seed?: boolean;
  /** Cloud named children place only their admitted enabling member, never the caller-supplied sender. */
  readonly authorizePrompt?: () => Promise<Extract<HumanActor, { kind: 'member' }>>;
}

/** The child's side of a run, over the runtime of the session its host booted for it. */
export async function remoteChildLane(
  runtime: DirectHarnessRuntime,
  options: RemoteChildLaneOptions,
): Promise<RemoteChild> {
  const { init } = options;
  // The parent wrote these from its own `AgentMessage`s; JSON only carried them across.
  if (options.seed)
    for (const message of init.history ?? []) await runtime.appendMessage(message as unknown as AgentMessage);
  const hold = async () => {
    const parent = options.link();
    if (!parent) throw new Error('The parent session is not connected.');
    return parent.hold();
  };
  const methods = childRuntimeMethods(runtime, init.runId, init.intercom ? hold : undefined);
  const send = (event: RemoteChildEvent) => {
    // Observation only: a lost event leaves the parent's run status a step behind, never the run itself.
    void options
      .link()
      ?.event(event)
      .catch((error: unknown) => warnDropped(`${event.type} event`, error));
  };
  const unsubscribe = [
    methods.onUsage?.((usage) => send({ type: 'usage', usage })),
    methods.onConfig?.((config) => send({ type: 'config', config })),
    methods.onToolStart?.((toolCallId) => send({ type: 'tool_start', toolCallId })),
  ];
  // The session's live state, for a thread view in the parent. A listener waits for its send, so states that
  // arrive meanwhile fold into the newest one. ponytail: sent whether or not a thread is open; tell the child
  // when one opens if the sends cost too much.
  const session = createAgentSessionRuntime({
    runtime,
    sessionId: runtime.sessionId,
    sessionName: init.agent,
    cwd: '',
  });
  unsubscribe.push(
    session.state.subscribe((state) =>
      options
        .link()
        ?.event({ type: 'state', state })
        .catch((error: unknown) => warnDropped('state event', error)),
    ),
  );
  const readPage = childTranscriptReader(runtime.harness, runtime.lane, runtime.sessionId);
  return {
    async prompt(input) {
      const member = await options.authorizePrompt?.();
      const task = typeof input === 'string' ? input : input.text;
      const text = member
        ? await promptForAssistantText(runtime, task, undefined, init.runId, () =>
            runtime.submitWorkflowPrompt(task, member, init.runId),
          )
        : await methods.prompt(input);
      if (typeof text === 'string') return text;
      // A turn that failed, such as on a provider error, leaves no text: the parent hears why, not an empty success.
      const newest = (await runtime.readEntries()).entries.findLast((entry) => entry.type === 'message');
      const last = (newest?.type === 'message' ? newest.message : undefined) as
        | { role: string; stopReason?: string; errorMessage?: string }
        | undefined;
      if (last?.role === 'assistant' && last.stopReason === 'error')
        throw new Error(safeModelErrorMessage(last.errorMessage));
      if (last?.role !== 'assistant') throw new Error('The subagent turn ended before the model answered.');
      return undefined;
    },
    steer: async (input, delivery) => {
      if (options.authorizePrompt) throw new Error('Named subagent steering is unavailable.');
      return delivery === 'followUp' ? methods.followUp!(input) : methods.steer(input);
    },
    abort: () => methods.abort(),
    readTranscriptPage: (request) => readPage(request, undefined),
    async release() {
      for (const stop of unsubscribe.splice(0)) stop?.();
      await session.dispose();
    },
  };
}
