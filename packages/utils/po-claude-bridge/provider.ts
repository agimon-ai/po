// The claude-bridge provider: streams a pi context through the Claude Agent
// SDK. Based on pi-claude-bridge, adapted to BridgeRuntime and durable turn lifetimes.

const textEncoder = new TextEncoder();

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

import { query, type EffortLevel, type Query, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Api, AssistantMessageEventStream, Context, Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import * as piAi from '@earendil-works/pi-ai';
import { Effect, Exit, Layer, ManagedRuntime, Option, Scope } from 'effect';

import { PROVIDER_ID, convertPiMessages } from './convert.js';
import {
  extractAllToolResults as _extractAllToolResults,
  isAbortedToolResult,
  type McpResult,
} from './extract-tool-results.js';
import { buildMcpServers, contextForToolResults, resolveMcpTools } from './mcp-bridge.js';
import { claudeCodeModelId } from './models.js';
import {
  buildSystemPromptAppend,
  buildHarnessAppend,
  type HarnessPrompt,
  extractUserPrompt,
  extractUserPromptBlocks,
  wrapPromptStream,
  wrapSteeringStream,
} from './prompt.js';
import { QueryContext } from './query-state.js';
import type { BridgeRuntime } from './runtime.js';
import { childOptions } from './sdk-options.js';
import { SessionStore } from './session-store.js';
import { claimCurrentPiStream, consumeQuery, finalizeCurrentStream, markStreamComplete } from './stream-processing.js';
import { REASONING_TO_EFFORT } from './tool-mapping.js';
import { normalizeBridgeContext } from './transcript.js';

// Compat: use factory if available, else fall back to constructor
const _piAi = piAi as Record<string, unknown> & typeof piAi;
const newAssistantMessageEventStream: () => AssistantMessageEventStream =
  typeof _piAi.createAssistantMessageEventStream === 'function'
    ? (_piAi.createAssistantMessageEventStream as () => AssistantMessageEventStream)
    : () => new (_piAi.AssistantMessageEventStream as new () => AssistantMessageEventStream)();

type Snapshot = ReadonlyMap<string, string>;

function unstableDelta(previous: Snapshot | undefined, current: Snapshot | undefined): string {
  if (!current) return '';
  const changes: string[] = [];
  for (const [id, text] of current) if (previous?.get(id) !== text) changes.push(text);
  for (const id of previous?.keys() ?? []) {
    if (!current.has(id)) changes.push(`Informational context cleared: ${JSON.stringify(id)}`);
  }
  return changes.join('\n\n');
}

function entryIndexDelta(previous: Snapshot | undefined, current: Snapshot | undefined): string {
  if (!current?.size) return '';
  if (!previous?.size) {
    return `<context-entry-ids>\n${[...current.values()].join('\n')}\n</context-entry-ids>`;
  }
  for (const [id, text] of previous) {
    // A new collision can add a display hint to a row already delivered.
    const next = current.get(id);
    if (next !== text && next?.replace(/ ~[0-9a-f]{4}$/u, '') !== text) {
      return `<context-entry-ids>\n${[...current.values()].join('\n')}\n</context-entry-ids>`;
    }
  }
  const added: string[] = [];
  for (const [id, text] of current) {
    if (!previous.has(id)) added.push(text);
  }
  if (!added.length) return '';
  return `<context-entry-ids>\n${added.join('\n')}\n</context-entry-ids>`;
}

type BridgeOptions = SimpleStreamOptions & {
  poBeforeSend?: () => Promise<() => void>;
  onCacheObservation?: (payload: unknown, reason?: string) => void;
};

export type StreamSimpleFn = (
  model: Model<Api>,
  context: Context,
  options?: BridgeOptions,
) => AssistantMessageEventStream;

export type ModelRef = { provider: string; id: string };

export type ClaudeBridgeStreamFn = StreamSimpleFn & {
  resetSession: () => void;
  shutdownSession: (sessionId: string | undefined) => Promise<void>;
  /** Cancel every live query of `sessionId` now, including one idle after a toolUse turn. */
  abortRun: (sessionId: string | undefined) => void;
  /** Abort idle queries in `sessionId` that `model` no longer runs. */
  releaseStaleQueries: (model: ModelRef | undefined, sessionId: string | undefined) => void;
};

// Prompt for a query picking up tool results after a model swap or lost query.
// The results are in the rebuilt session, so Claude only needs to be told to go on.
export const HANDOFF_PROMPT = 'Continue the task using the tool results above.';

/** Grace for a clean SDK interrupt before the CLI process is hard-killed. */
const INTERRUPT_GRACE = '300 millis';

/** Optional host lifecycle hooks, keyed by provider (pi) session id. Each member is
 *  feature-detected: hosts register the bridge handler they support. */
export interface ProviderSessionLifecycle {
  onAbortRun?: (handler: (sessionId: string | undefined) => void) => unknown;
  onTurnStart?: (handler: (sessionId: string | undefined) => void) => unknown;
  onDisposeSession?: (handler: (sessionId: string | undefined) => Promise<void>) => unknown;
}

/** Optional host Effect runtime used for async query teardown. */
export interface HostRuntime {
  runPromise: <A, E>(effect: Effect.Effect<A, E>) => Promise<A>;
  runFork: <A, E>(effect: Effect.Effect<A, E>) => unknown;
}

export function createStreamClaudeAgentSdk(
  runtime: BridgeRuntime,
  scope?: { cwd?: string; prompt?: HarnessPrompt; lifecycle?: ProviderSessionLifecycle; hostRuntime?: HostRuntime },
): ClaudeBridgeStreamFn {
  const scopedCwd = scope?.cwd ?? runtime.host.cwd();
  const debug = (...args: unknown[]) => runtime.logger.debug(...args);
  const diagDump = (label: string, data: Record<string, unknown>) => runtime.logger.diagDump(label, data);
  const makeCliDebugOptions = (tag: string) => runtime.logger.makeCliDebugOptions(tag);
  const ctx = () => runtime.queryState.ctx();
  const detachContext = (c: QueryContext) => runtime.queryState.detachContext(c);
  // One mount-scoped runtime, created only when the host supplies none.
  let mountRuntime: HostRuntime | undefined;
  const teardownRuntime = (): HostRuntime => scope?.hostRuntime ?? (mountRuntime ??= ManagedRuntime.make(Layer.empty));
  const activeQueryContexts = new Set<QueryContext>();
  const bindQuerySignal = new WeakMap<QueryContext, (signal?: AbortSignal) => void>();
  const pendingCacheDiags = new WeakMap<QueryContext, Promise<void>>();
  const queryTools = new WeakMap<QueryContext, Map<string, string>>();
  const producedCalls = new WeakMap<QueryContext, Map<string, string>>();
  const promptHistory = new WeakMap<
    SessionStore,
    {
      owner: string | undefined;
      cwd: string;
      model: string;
      hostPromptHash: Promise<string>;
      toolsHash: Promise<string>;
      startedAt: number;
      hostPromptLines: string[];
      toolKeys: string[];
    }
  >();
  const failedQueries: Array<{
    sessionId: string | undefined;
    modelId: string;
    toolCallIds: string[];
    owner: Context['messages'][number] | null;
    errorMessage: string;
  }> = [];

  // Keep closing owners discoverable for shutdown, but never for result routing.
  const completions = new Map<QueryContext, Promise<void>>();
  let generation: { owner: string | undefined; active: boolean } | undefined;
  function resetSession() {
    generation = undefined;
    runtime.sessions.clear();
  }
  async function shutdownSession(sessionId: string | undefined) {
    const captured = generation;
    const owners = [...completions].filter(([c]) => c.sessionId === sessionId);
    for (let i = failedQueries.length - 1; i >= 0; i--) {
      if (failedQueries[i].sessionId === sessionId) failedQueries.splice(i, 1);
    }
    for (const [c] of owners) releaseQuery(c);
    await Promise.all(owners.map(([, done]) => done));
    if (generation === captured && (!captured || captured.owner === sessionId)) resetSession();
  }
  function releaseQuery(queryCtx: QueryContext): void {
    queryCtx.abort?.();
  }
  function abortRun(sessionId: string | undefined): void {
    for (const queryCtx of completions.keys()) {
      if (queryCtx.released || queryCtx.sessionId !== sessionId) continue;
      diagDump('query_release', { source: 'abort_run', hasStream: Boolean(queryCtx.currentPiStream) });
      releaseQuery(queryCtx);
    }
  }
  const lifecycle = scope?.lifecycle;
  if (typeof lifecycle?.onAbortRun === 'function') lifecycle.onAbortRun(abortRun);
  if (typeof lifecycle?.onTurnStart === 'function')
    lifecycle.onTurnStart((sessionId) => debug(`provider: turn start for ${sessionId ?? 'unknown session'}`));
  if (typeof lifecycle?.onDisposeSession === 'function') lifecycle.onDisposeSession(shutdownSession);
  // pi applies a model switch at the next turn of a running agent loop, so a
  // query can be left waiting on MCP tool results that go to another model.
  // Only idle queries (no pi stream mid-turn) owned by the same pi session are
  // released; queries without a session id are never touched.
  function releaseStaleQueries(model: ModelRef | undefined, sessionId: string | undefined): void {
    if (!sessionId) return;
    for (let i = failedQueries.length - 1; i >= 0; i--) {
      const failure = failedQueries[i];
      if (failure.sessionId === sessionId && !(model?.provider === PROVIDER_ID && model.id === failure.modelId)) {
        failedQueries.splice(i, 1);
      }
    }
    // Releasing a query mutates the set, so iterate a stable snapshot.
    const activeQueries = [...activeQueryContexts];
    for (const queryCtx of activeQueries) {
      if (queryCtx.sessionId !== sessionId || queryCtx.currentPiStream) continue;
      if (model?.provider === PROVIDER_ID && model.id === queryCtx.modelId) continue;
      debug(
        `provider: releasing idle query for model ${queryCtx.modelId} (now ${model ? `${model.provider}/${model.id}` : 'none'}), pendingHandlers=${queryCtx.pendingToolCalls.size}`,
      );
      diagDump('query_release', {
        source: 'stale',
        now: model ? `${model.provider}/${model.id}` : null,
        queryModel: queryCtx.modelId,
      });
      releaseQuery(queryCtx);
    }
  }

  function extractAllToolResults(context: Context): McpResult[] {
    const { results, stopIdx } = _extractAllToolResults(
      context.messages as unknown as Array<{
        role: string;
        [key: string]: unknown;
      }>,
    );
    debug(
      `extractAllToolResults: ${results.length} results from ${context.messages.length} msgs, stopped at index ${stopIdx}`,
    );
    debug(`extractAllToolResults: all msg roles:`, context.messages.map((m, i) => `[${i}]${m.role}`).join(' '));
    for (let r = 0; r < results.length; r++) {
      debug(
        `extractAllToolResults: result[${r}] id=${results[r].toolCallId}${results[r].isError ? ' ERROR' : ''} preview:`,
        JSON.stringify(results[r].content).slice(0, 150),
      );
    }
    return results;
  }

  function streamClaudeAgentSdk(
    model: Model<Api>,
    rawContext: Context,
    options?: BridgeOptions,
  ): AssistantMessageEventStream {
    const context = normalizeBridgeContext(rawContext);
    const stream = newAssistantMessageEventStream();
    let streamOwner: QueryContext | undefined;
    const push = stream.push.bind(stream);
    stream.push = (event) => {
      // Capture before publishing: the host owns (and may mutate) this message
      // afterwards.
      if (event.type === 'done' && event.reason === 'toolUse' && streamOwner) {
        const calls = new Map<string, string>();
        for (const message of convertPiMessages([event.message], customToolNameToSdk, model.id).anthropicMessages) {
          if (!Array.isArray(message.content)) continue;
          for (const block of message.content) {
            if (block.type === 'tool_use' && streamOwner.turnToolCallIds.includes(block.id))
              calls.set(block.id, JSON.stringify(block));
          }
        }
        producedCalls.set(streamOwner, calls);
      }
      return push(event);
    };
    const cwd = (options as { cwd?: string } | undefined)?.cwd ?? scopedCwd;
    const { child, ttl, diagnostics } = childOptions(
      runtime.host.env(),
      runtime.providerSettings,
      false,
      options?.cacheRetention,
    );
    const { mcpTools, customToolNameToSdk, customToolNameToPi } = resolveMcpTools(context, runtime.askClaudeToolName);
    const appendSystemPrompt = runtime.providerSettings.appendSystemPrompt !== false;
    const host = scope?.prompt?.(context, options?.metadata);
    const systemPromptAppend = host
      ? buildHarnessAppend(host.policy)
      : buildSystemPromptAppend(
          appendSystemPrompt,
          context.systemPrompt as string | string[] | undefined,
          mcpTools,
          runtime.host,
        );
    // Compare the effective append, not host sections stripped by the bridge.
    const entries = host?.information;
    const snapshot = entries && new Map(entries.map(({ id, text }) => [id, text]));
    const indexEntries = host?.entryIndex;
    const entryIndex = indexEntries && new Map(indexEntries.map(({ id, text }) => [id, text]));
    const policy = JSON.stringify({
      managedContext: snapshot !== undefined,
      cwd,
      systemPromptAppend,
      settings: { ...runtime.providerSettings, promptCacheTtl: ttl },
    });
    const toolSchemas = new Map(mcpTools.map((tool) => [tool.name, JSON.stringify(tool.parameters)]));
    if (options?.signal?.aborted) {
      const cancelled = new QueryContext();
      cancelled.resetTurnState(model);
      cancelled.turnOutput!.stopReason = 'aborted';
      cancelled.turnOutput!.errorMessage = 'Operation aborted';
      queueMicrotask(() => {
        stream.push({ type: 'error', reason: 'aborted', error: cancelled.turnOutput! });
        markStreamComplete(stream);
        stream.end();
      });
      return stream;
    }
    releaseStaleQueries(model, options?.sessionId);

    // pi-ai's published Message role union omits "developer", which oh-my-pi's
    // runtime does send; role is a plain string at runtime regardless.
    const lastMsgRole = context.messages[context.messages.length - 1]?.role as string | undefined;
    debug(
      `provider: streamClaudeAgentSdk called, activeQuery=${!!ctx().activeQuery}, lastMsgRole=${lastMsgRole}, isReentrant=${ctx().activeQuery !== null}`,
    );

    const freshUser = lastMsgRole === 'user' || lastMsgRole === 'developer';
    if (freshUser) {
      for (let i = failedQueries.length - 1; i >= 0; i--) {
        const failure = failedQueries[i];
        const ownsContext =
          options?.sessionId !== undefined
            ? failure.sessionId === options.sessionId
            : failure.sessionId === undefined && failure.owner !== null && context.messages.includes(failure.owner);
        if (ownsContext) failedQueries.splice(i, 1);
      }
    }
    const activeQuery = ctx().activeQuery !== null;
    const allResults = activeQueryContexts.size > 0 || failedQueries.length > 0 ? extractAllToolResults(context) : [];
    const failedQuery = failedQueries.find(
      (failure) =>
        !freshUser &&
        failure.sessionId === options?.sessionId &&
        (failure.sessionId !== undefined || (failure.owner !== null && context.messages.includes(failure.owner))) &&
        failure.modelId === model.id &&
        allResults.some((result) => result.toolCallId !== undefined && failure.toolCallIds.includes(result.toolCallId)),
    );
    if (failedQuery) {
      failedQueries.splice(failedQueries.indexOf(failedQuery), 1);
      const failed = new QueryContext();
      failed.resetTurnState(model);
      failed.turnOutput!.stopReason = 'error';
      failed.turnOutput!.errorMessage = failedQuery.errorMessage;
      queueMicrotask(() => {
        stream.push({ type: 'error', reason: 'error', error: failed.turnOutput! });
        markStreamComplete(stream);
        stream.end();
      });
      return stream;
    }
    let resultCtx =
      allResults.length > 0
        ? contextForToolResults(allResults, activeQueryContexts, {
            sessionId: options?.sessionId,
            modelId: model.id,
            messages: context.messages,
          })
        : undefined;
    // A stopped run's tool results come back aborted. Never feed them (or a
    // later user turn) into the stale query: retire it and start clean.
    const abortedIds = allResults.filter(isAbortedToolResult).map((result) => result.toolCallId);
    let refusedResume = false;
    if (abortedIds.length > 0) {
      for (const queryCtx of activeQueryContexts) {
        if (queryCtx !== resultCtx && !queryCtx.turnToolCallIds.some((id) => abortedIds.includes(id))) continue;
        diagDump('query_release', { source: 'aborted_results', hasStream: Boolean(queryCtx.currentPiStream) });
        releaseQuery(queryCtx);
        refusedResume = true;
      }
      resultCtx = undefined;
    }
    if (resultCtx?.currentPiStream) {
      const rejected = new QueryContext();
      rejected.resetTurnState(model);
      const error = rejected.turnOutput!;
      error.stopReason = 'error';
      error.errorMessage = 'Claude query already has an attached stream';
      stream.push({ type: 'error', reason: 'error', error });
      markStreamComplete(stream);
      stream.end();
      return stream;
    }
    const liveTools = resultCtx ? queryTools.get(resultCtx) : undefined;
    const toolsChanged =
      liveTools !== undefined && [...liveTools].some(([name, schema]) => toolSchemas.get(name) !== schema);
    const canonicalCalls = resultCtx ? producedCalls.get(resultCtx) : undefined;
    const incomingCalls = new Map<string, string>();
    if (resultCtx) {
      for (const message of convertPiMessages(
        context.messages.filter((m) => m.role === 'assistant'),
        customToolNameToSdk,
        model.id,
      ).anthropicMessages) {
        if (!Array.isArray(message.content)) continue;
        for (const block of message.content) {
          if (block.type === 'tool_use') incomingCalls.set(block.id, JSON.stringify(block));
        }
      }
    }
    const callsChanged =
      resultCtx !== undefined &&
      canonicalCalls !== undefined &&
      allResults.some(
        (result) =>
          result.toolCallId &&
          resultCtx!.turnToolCallIds.includes(result.toolCallId) &&
          (!canonicalCalls?.has(result.toolCallId) ||
            canonicalCalls.get(result.toolCallId) !== incomingCalls.get(result.toolCallId)),
      );
    const reminder = resultCtx && unstableDelta(resultCtx.unstableSnapshot, snapshot);
    const indexReminder = resultCtx && entryIndexDelta(resultCtx.entryIndexSnapshot, entryIndex);
    const combinedReminder = [reminder, indexReminder].filter(Boolean).join('\n\n');
    // Prefer a waiting MCP handler. For early results only use a call from this turn.
    const carrier =
      combinedReminder && resultCtx
        ? (allResults.find(({ toolCallId: id }) => id && resultCtx?.pendingToolCalls.has(id)) ??
          allResults.find(
            ({ toolCallId: id }) =>
              id &&
              resultCtx?.turnToolCallIds.includes(id) &&
              !resultCtx.settledCalls.has(id) &&
              !resultCtx.pendingResults.has(id),
          ))
        : undefined;
    const contextChanged =
      resultCtx !== undefined &&
      ((reminder && !carrier) ||
        callsChanged ||
        !resultCtx.sessions?.matchesPrefix(context.messages, customToolNameToSdk, model.id, cwd, options?.sessionId));
    let resetReason: string | undefined = refusedResume ? 'aborted' : undefined;
    if (resultCtx && (resultCtx.policy !== policy || toolsChanged || contextChanged) && !resultCtx.currentPiStream) {
      debug(
        `provider: releasing live query, policyChanged=${resultCtx.policy !== policy} toolsChanged=${toolsChanged} contextChanged=${contextChanged}`,
      );
      const before = JSON.parse(resultCtx.policy || '{}') as Record<string, unknown>;
      const after = JSON.parse(policy) as Record<string, unknown>;
      resetReason = toolsChanged
        ? 'tools'
        : contextChanged
          ? 'context'
          : before.systemPromptAppend !== systemPromptAppend
            ? 'system_prompt'
            : (before.settings as { promptCacheTtl?: string } | undefined)?.promptCacheTtl !== ttl
              ? 'ttl'
              : 'policy';
      diagDump('query_release', {
        source: resetReason,
        policyKeys: Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key])),
        tools: [...(liveTools ?? [])]
          .filter(([name, schema]) => toolSchemas.get(name) !== schema)
          .map(([name]) => `${name}:${toolSchemas.has(name) ? 'schema' : 'removed'}`),
      });
      releaseQuery(resultCtx);
      resultCtx = undefined;
    }
    // pi runs one agent loop per session, so a tool-bearing call that delivers
    // nothing to this session's idle query has moved past its tool calls: that
    // query would wait forever. Side calls (compaction) carry no tools.
    if (!resultCtx && options?.sessionId && mcpTools.length > 0) {
      const activeQueries = [...activeQueryContexts];
      for (const queryCtx of activeQueries) {
        if (queryCtx.sessionId !== options.sessionId || queryCtx.currentPiStream) continue;
        resetReason ??= 'orphan';
        diagDump('query_release', {
          source: 'orphan',
          queryModel: queryCtx.modelId,
          pending: [...queryCtx.pendingToolCalls.keys()],
        });
        releaseQuery(queryCtx);
      }
    }
    try {
      options?.onCacheObservation?.(
        { systemPrompt: systemPromptAppend, tools: mcpTools, messages: context.messages },
        resetReason,
      );
    } catch (error) {
      // Observer errors may contain prompt text. Record the failure without exposing it or retrying delivery.
      runtime.logger.warn('claude_bridge.cache_observation_failed', {
        threwError: error instanceof Error,
        continuingDelivery: true,
      });
      diagDump('cache_observation_failed', { threwError: error instanceof Error, continuingDelivery: true });
    }
    const isReentrantUserQuery =
      activeQuery && (lastMsgRole === 'user' || lastMsgRole === 'developer') && allResults.length === 0;
    if (isReentrantUserQuery) {
      debug(
        `provider: active query user-only call treated as reentrant fresh query, waitingHandlers=${ctx().pendingToolCalls.size}, ctx.msgs=${context.messages.length}`,
      );
    }

    // --- Tool result delivery ---
    if (resultCtx) {
      streamOwner = resultCtx;
      claimCurrentPiStream(stream, 'tool-result', resultCtx);
      void (async () => {
        try {
          resultCtx.resetTurnState(model);
          bindQuerySignal.get(resultCtx)?.(options?.signal);
          diagDump('cache_query_reuse', resultCtx.cacheDiagnostics);
          debug(
            `provider: tool results, ${allResults.length} results, ${resultCtx.pendingToolCalls.size} waiting handlers, ctx.msgs=${context.messages.length}`,
          );
          // Steering sent while tools ran reaches Claude as a user turn queued with
          // these results. Appended to a tool result, Claude reads it as data and
          // ignores a redirect. Queue it first so the CLI holds it when results land.
          const steering: Parameters<typeof wrapSteeringStream>[0] = [];
          for (const message of resultCtx.sessions?.unacceptedTail(context.messages) ?? []) {
            const role = message.role as string;
            if (role !== 'user' && role !== 'developer') continue;
            const userPrompt = extractUserPromptBlocks([message], runtime.logger) ?? extractUserPrompt([message]);
            if (userPrompt) steering.push(userPrompt);
          }
          if (steering.length > 0) {
            debug(`provider: steering ${steering.length} user message(s) into the running query`);
            const input = wrapSteeringStream(steering);
            if (options?.poBeforeSend) {
              const commit = await options.poBeforeSend();
              if (resultCtx.released || options.signal?.aborted || resultCtx.currentPiStream !== stream) return;
              commit();
            }
            void (resultCtx.activeQuery as Query)
              .streamInput(input)
              .catch((error) => debug('provider: steering delivery failed', error));
          }
          for (const original of allResults) {
            const result: McpResult =
              original === carrier && combinedReminder
                ? { ...original, content: [...original.content, { type: 'text', text: combinedReminder }] }
                : original;
            const id = result.toolCallId;
            if (id && resultCtx.pendingToolCalls.has(id)) {
              const pending = resultCtx.pendingToolCalls.get(id)!;
              debug(
                `provider: resolving ${pending.toolName} [${id}]${result.isError ? ' (error)' : ''}`,
                JSON.stringify(original.content).slice(0, 200),
              );
              if (options?.poBeforeSend) {
                const commit = await options.poBeforeSend();
                if (resultCtx.released || options.signal?.aborted || resultCtx.currentPiStream !== stream) return;
                if (resultCtx.pendingToolCalls.get(id) !== pending) throw new Error('Claude tool handler changed');
                commit();
              }
              pending.resolve(result);
              resultCtx.pendingToolCalls.delete(id);
            } else if (id && !resultCtx.settledCalls.has(id) && !resultCtx.pendingResults.has(id)) {
              if (original === carrier) resultCtx.queuedReminder = result;
              if (options?.poBeforeSend) resultCtx.queuedGuards.set(result, options.poBeforeSend);
              resultCtx.pendingResults.set(id, result);
              debug(`provider: queued result [${id}] (${resultCtx.pendingResults.size} pending)`);
            } else {
              debug(`WARNING: tool result without toolCallId, cannot match`);
            }
            if (resultCtx.pendingToolCalls.size > 0 && resultCtx.pendingResults.size > 0) {
              debug(
                `BUG: both maps non-empty! handlers=${resultCtx.pendingToolCalls.size} results=${resultCtx.pendingResults.size}`,
              );
            }
          }
          if (resultCtx.pendingToolCalls.size > 0) {
            debug(
              `WARNING: ${resultCtx.pendingToolCalls.size} MCP handlers still waiting after delivering ${allResults.length} results`,
            );
            runtime.ui?.notify(
              `Claude bridge: ${resultCtx.pendingToolCalls.size} tool handler(s) still waiting — provider may be stuck`,
              'warning',
            );
          }

          resultCtx.unstableSnapshot = snapshot;
          if (carrier || !indexReminder) resultCtx.entryIndexSnapshot = entryIndex;
          resultCtx.sessions?.accept(context.messages, customToolNameToSdk, model.id);
          resultCtx.latestCursor = Math.max(resultCtx.latestCursor, context.messages.length);
        } catch (error) {
          resultCtx.fail?.(error);
        }
      })();
      return stream;
    }

    // The SDK query may have ended while a host tool was still running. A new
    // provider call with its results means the host is continuing, not cancelling.
    // Recover just like a model handoff instead of manufacturing an empty stop.
    const lastMsg = context.messages.at(-1);
    const isHandoff = lastMsg?.role === 'toolResult';
    if (isHandoff) {
      const ids = allResults.map((result) => result.toolCallId);
      diagDump('handoff', {
        sessionId: options?.sessionId ?? null,
        modelId: model.id,
        resultIds: ids,
        extracted: allResults.length,
        lastResultId: (lastMsg as { toolCallId?: string }).toolCallId ?? null,
        failed: failedQueries.length,
        contexts: [...activeQueryContexts].map((c) => ({
          active: Boolean(c.activeQuery),
          released: c.released,
          model: c.modelId,
          session: c.sessionId ?? null,
          hasStream: Boolean(c.currentPiStream),
          stop: c.turnOutput?.stopReason ?? null,
          turnIds: c.turnToolCallIds,
          pending: [...c.pendingToolCalls.keys()],
          queued: [...c.pendingResults.keys()],
        })),
      });
    }

    // --- Fresh query ---
    // Recompute after releases: queryState is shared within this bridge runtime.
    const isReentrant = generation?.active === true;
    const sessions = isReentrant ? new SessionStore(undefined, runtime.host, runtime.logger) : runtime.sessions;
    const queryCtx = isReentrant || ctx().activeQuery !== null ? new QueryContext() : ctx();
    queryCtx.logger = { debug, diagDump };
    debug(`provider: fresh query setup, isReentrant=${isReentrant}, activeContexts=${activeQueryContexts.size}`);

    streamOwner = queryCtx;
    claimCurrentPiStream(stream, 'fresh-query', queryCtx);
    queryCtx.pendingToolCalls.clear();
    queryCtx.pendingResults.clear();
    queryCtx.resetTurnState(model);
    queryCtx.latestCursor = 0;
    queryCtx.modelId = model.id;
    queryCtx.sessionId = options?.sessionId;
    queryCtx.sessions = sessions;
    queryCtx.policy = policy;
    queryTools.set(queryCtx, toolSchemas);

    const initialMessageCount = context.messages.length;
    const token = { owner: queryCtx.sessionId, active: true };
    if (!isReentrant) generation = token;
    const ownsStore = () => isReentrant || generation === token;
    const lifetime = Scope.makeUnsafe();
    let interrupted: Promise<boolean> | undefined;
    const abortController = new AbortController();
    const queryStartedAt = performance.now();
    let complete!: () => void;
    completions.set(
      queryCtx,
      new Promise<void>((resolve) => {
        complete = resolve;
      }),
    );
    let sdkQuery: Query | undefined;
    let cancelled = false;
    // Closes the CLI query. A cancel waits briefly for the interrupt sent in
    // finish() before hard-killing; returns whether the interrupt was clean.
    const closeQuery = Effect.gen(function* () {
      let clean = false;
      if (cancelled) {
        const pending = interrupted;
        if (pending) {
          clean = Option.getOrElse(
            yield* Effect.promise(() => pending).pipe(Effect.timeoutOption(INTERRUPT_GRACE)),
            () => false,
          );
        }
        abortController.abort();
      }
      yield* Effect.sync(closeSdkQuery);
      return clean;
    });
    function closeSdkQuery() {
      try {
        sdkQuery?.close();
      } catch (error) {
        debug('provider: close failed', error);
      }
    }

    let currentSignal: AbortSignal | undefined;
    const onSignalAbort = () => {
      const reason = currentSignal?.reason;
      // Pi ends every generation invocation by aborting its signal, including a
      // completed tool-use turn. That is not cancellation: keep the query and its
      // session so the tool results resume it and the prompt cache stays warm.
      // NOTE: an idle query whose results go to another host waits until the
      // orphan or stale release; release here per host if that leak matters.
      if (
        !queryCtx.currentPiStream &&
        queryCtx.turnOutput?.stopReason === 'toolUse' &&
        reason instanceof Error &&
        /^Task \d+ invocation has ended$/.test(reason.message)
      ) {
        currentSignal = undefined;
        return;
      }
      diagDump('query_release', {
        source: 'signal',
        reason: String(reason instanceof Error ? `${reason.name}: ${reason.message}` : reason).slice(0, 160),
        hasStream: Boolean(queryCtx.currentPiStream),
        stopReason: queryCtx.turnOutput?.stopReason ?? null,
      });
      // Delivered tool calls belong to the host. End the idle query now;
      // a later invocation replays its transcript with the tool results.
      releaseQuery(queryCtx);
    };
    const bindSignal = (signal?: AbortSignal) => {
      currentSignal?.removeEventListener('abort', onSignalAbort);
      currentSignal = signal;
      if (signal?.aborted) onSignalAbort();
      else signal?.addEventListener('abort', onSignalAbort, { once: true });
    };
    bindQuerySignal.set(queryCtx, bindSignal);
    function finish(reason: 'stop' | 'error' | 'aborted', error?: unknown, capturedSessionId?: string) {
      if (queryCtx.released) return;
      if (reason === 'stop' && queryCtx.queuedReminder) {
        reason = 'error';
        error = new Error('Claude query ended before context delivery');
      }
      queryCtx.released = true;
      token.active = false;
      cancelled = reason === 'aborted';
      // A denied continuation must not resume Claude through a cleanup result.
      if (reason === 'error' && sdkQuery) abortController.abort();
      // Interrupt first, so Claude stops before its waiting tools fail.
      if (cancelled && sdkQuery) {
        try {
          interrupted = sdkQuery.interrupt().then(
            () => true,
            (error) => {
              debug('provider: interrupt failed', error);
              return false;
            },
          );
        } catch (error) {
          debug('provider: interrupt failed', error);
        }
      }
      // A turn cut off mid-stream leaves a partial the CLI and pi disagree on.
      const unaligned = Boolean(queryCtx.currentPiStream);
      activeQueryContexts.delete(queryCtx);
      detachContext(queryCtx);
      queryCtx.activeQuery = null;
      queryCtx.abort = queryCtx.fail = null;
      bindSignal(undefined);
      bindQuerySignal.delete(queryCtx);
      try {
        if (ownsStore()) {
          if (cancelled) sessions.markAborted();
          else if (reason === 'error') sessions.clear();
          else {
            const id = capturedSessionId ?? sessions.current?.sessionId;
            if (id) {
              sessions.commit(
                id,
                Math.max(initialMessageCount, queryCtx.latestCursor, sessions.current?.cursor ?? 0),
                cwd,
                token.owner,
                queryCtx.unstableSnapshot,
                queryCtx.entryIndexSnapshot,
              );
            }
          }
        }
        for (const pending of queryCtx.pendingToolCalls.values()) {
          pending.resolve({
            isError: true,
            content: [{ type: 'text', text: cancelled ? 'Operation aborted' : 'Query ended' }],
          });
        }
        queryCtx.pendingToolCalls.clear();
        queryCtx.pendingResults.clear();
        if (reason === 'stop') finalizeCurrentStream(queryCtx, queryCtx.turnOutput?.stopReason);
        else {
          const message = cancelled ? 'Operation aborted' : error instanceof Error ? error.message : String(error);
          const attached = queryCtx.currentPiStream;
          if (attached && queryCtx.turnOutput) {
            queryCtx.currentPiStream = null;
            queryCtx.turnOutput.stopReason = reason;
            queryCtx.turnOutput.errorMessage = message;
            attached.push({ type: 'error', reason, error: queryCtx.turnOutput });
            markStreamComplete(attached);
            attached.end();
          } else if (!cancelled && ownsStore() && queryCtx.turnToolCallIds.length) {
            failedQueries.push({
              sessionId: token.owner,
              modelId: model.id,
              toolCallIds: [...queryCtx.turnToolCallIds],
              owner: queryCtx.turnOutput,
              errorMessage: message,
            });
          }
        }
      } finally {
        const rotated = cancelled && ownsStore() ? sessions.current : null;
        let clean = false;
        teardownRuntime()
          .runPromise(
            Scope.addFinalizer(
              lifetime,
              closeQuery.pipe(
                Effect.tap((value: boolean) =>
                  Effect.sync(() => {
                    clean = value;
                  }),
                ),
              ),
            ).pipe(Effect.andThen(Scope.close(lifetime, Exit.void))),
          )
          .catch((error) => debug('provider: teardown failed', error))
          .finally(() => {
            // Reuse the Claude session only after a clean interrupt of an aligned
            // query; a hard kill or cut partial keeps the rotation.
            if (clean && !unaligned && rotated && sessions.current === rotated) sessions.keepAfterAbort();
            const finishClose = () => {
              completions.delete(queryCtx);
              complete();
              diagDump('query_close', {
                elapsedMs: Math.round(performance.now() - queryStartedAt),
                activeQueries: activeQueryContexts.size,
                aborted: cancelled,
                cleanInterrupt: clean,
              });
            };
            const pendingDiag = pendingCacheDiags.get(queryCtx);
            if (pendingDiag) {
              void pendingDiag.finally(finishClose);
            } else {
              finishClose();
            }
          });
      }
    }
    queryCtx.abort = () => finish('aborted');
    queryCtx.fail = (error) => finish('error', error);
    void startQuery().catch((error) => finish('error', error));
    return stream;

    async function startQuery() {
      // A handoff has no user prompt: sync every message (tool results included)
      // into the session and prompt with a synthetic continuation.
      const promptMessages: Context['messages'] = isHandoff
        ? [...context.messages, { role: 'user', content: HANDOFF_PROMPT, timestamp: Date.now() }]
        : context.messages;
      if (isHandoff) debug('provider: continuing tool results without a waiting query');
      const previous = sessions.committedSnapshot;
      const previousIndex = sessions.committedEntryIndex;
      if (!snapshot && previous) sessions.markRebuild();
      const syncResult = sessions.sync(promptMessages, cwd, customToolNameToSdk, model.id, options?.sessionId);
      sessions.accept(context.messages, customToolNameToSdk, model.id);
      const { sessionId: resumeSessionId } = syncResult;
      const promptBlocks = extractUserPromptBlocks(promptMessages, runtime.logger);
      let promptText = extractUserPrompt(promptMessages) ?? '';

      if (!promptText && !promptBlocks) {
        diagDump('empty_prompt', {
          contextLength: context.messages.length,
          lastMsgRole: lastMsg?.role,
          isReentrant,
          activeQueryContexts: activeQueryContexts.size,
          activeQueryExists: queryCtx.activeQuery !== null,
          sharedSession: sessions.current
            ? {
                sessionId: sessions.current.sessionId.slice(0, 8),
                cursor: sessions.current.cursor,
              }
            : null,
          messageRoles: context.messages.map((m, i) => `[${i}]${m.role}`).join(' '),
        });
        promptText = '[continue]';
      }

      // Rebuilt transcripts contain only host messages, never transport reminders.
      const resumed = syncResult.path === 'reuse' || syncResult.path === 'append';
      const delta = [
        unstableDelta(resumed ? previous : undefined, snapshot),
        entryIndexDelta(resumed ? previousIndex : undefined, entryIndex),
      ]
        .filter(Boolean)
        .join('\n\n');
      queryCtx.unstableSnapshot = snapshot;
      queryCtx.entryIndexSnapshot = entryIndex;
      if (delta) {
        if (promptBlocks) promptBlocks.push({ type: 'text', text: delta });
        else promptText += `\n\n${delta}`;
      }
      const prompt: string | AsyncIterable<SDKUserMessage> = promptBlocks ? wrapPromptStream(promptBlocks) : promptText;

      const mcpServers = buildMcpServers(mcpTools, queryCtx);
      const strictMcpConfigEnabled = runtime.providerSettings.strictMcpConfig !== false;
      const claudeExecutable = runtime.providerSettings.pathToClaudeCodeExecutable;

      const effort = options?.reasoning
        ? ((model.thinkingLevelMap?.[options.reasoning] as EffortLevel | undefined) ??
          REASONING_TO_EFFORT[options.reasoning])
        : undefined;

      const cliModel = claudeCodeModelId(model, runtime.longContextSettings);
      const extraArgs: Record<string, string | null> = { model: cliModel };
      if (strictMcpConfigEnabled) extraArgs['strict-mcp-config'] = null;
      if (effort) extraArgs['thinking-display'] = 'summarized';

      const queryOptions: NonNullable<Parameters<typeof query>[0]['options']> = {
        cwd,
        ...child,
        abortController,
        tools: [],
        permissionMode: 'bypassPermissions',
        includePartialMessages: true,
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: systemPromptAppend ? systemPromptAppend : undefined,
          ...(host || (appendSystemPrompt && context.systemPrompt && systemPromptAppend) ? { snapshot: false } : {}),
        },
        extraArgs,
        ...(effort ? { effort } : {}),
        ...(mcpServers ? { mcpServers } : {}),
        ...(resumeSessionId ? { resume: resumeSessionId } : {}),
        ...(claudeExecutable ? { pathToClaudeCodeExecutable: claudeExecutable } : {}),
        ...makeCliDebugOptions('provider'),
      };

      debug(
        'provider: fresh query',
        `model=${cliModel} msgs=${context.messages.length} tools=${mcpTools.length}`,
        `resume=${resumeSessionId?.slice(0, 8) ?? 'none'} effort=${effort ?? 'default'}`,
        `appendSys=${appendSystemPrompt} strictMcp=${strictMcpConfigEnabled}`,
      );

      const previousPrompt = promptHistory.get(sessions);
      const hostPromptHashPromise = sha256Hex(JSON.stringify(queryOptions.systemPrompt));
      const toolKeys = mcpTools.map(({ name, description, parameters }) =>
        JSON.stringify({ name, description, parameters }),
      );
      const toolsHashPromise = sha256Hex(`[${toolKeys.join(',')}]`);
      const hostPromptLines = (systemPromptAppend ?? '').split('\n');
      const firstDiff = (a: string[], b: string[]) => {
        const index = a.findIndex((value, i) => b[i] !== value);
        return index >= 0 ? index : a.length === b.length ? -1 : Math.min(a.length, b.length);
      };
      // The nearest markdown heading or opening tag at or above a line: names the section, not its text.
      const sectionAbove = (lines: string[], index: number) => {
        for (let i = Math.min(index, lines.length - 1); i >= 0; i--) {
          const heading = /^\s*(#{1,6})\s+(\S.*)$/.exec(lines[i]);
          if (heading)
            return {
              section: `${heading[1]} ${heading[2]
                .replace(/[^\w .:/()-]/g, '')
                .trim()
                .slice(0, 60)}`,
              offset: index - i,
            };
          const tag = /^\s*<([A-Za-z][\w-]{0,40})[\s>]/.exec(lines[i]);
          if (tag) return { section: `<${tag[1]}>`, offset: index - i };
        }
        return { section: '', offset: -1 };
      };
      const promptComparable =
        options?.sessionId !== undefined &&
        previousPrompt !== undefined &&
        previousPrompt.owner === options.sessionId &&
        previousPrompt.cwd === cwd &&
        previousPrompt.model === model.id;
      const startedAt = performance.now();
      queryCtx.cacheDiagnostics = {
        queryId: crypto.randomUUID(),
        ...(options?.sessionId !== undefined ? { 'po.session.id': options.sessionId } : {}),
        ...diagnostics,
      };
      const cacheQueryBase = {
        ...queryCtx.cacheDiagnostics,
        syncPath: syncResult.path,
        promptComparable,
        ...(promptComparable
          ? {
              gapMs: Math.round(startedAt - previousPrompt.startedAt),
              ...(() => {
                const line = firstDiff(previousPrompt.hostPromptLines, hostPromptLines);
                if (line < 0) return { hostPromptFirstChangedLine: line };
                const { section, offset } = sectionAbove(hostPromptLines, line);
                return {
                  hostPromptFirstChangedLine: line,
                  // No "prompt" in this key: the logsink hashes string values under prompt-like keys.
                  systemChangedSection: section,
                  systemChangedSectionOffset: offset,
                };
              })(),
              firstChangedTool: firstDiff(previousPrompt.toolKeys, toolKeys),
            }
          : {}),
        hostPromptLineCount: hostPromptLines.length,
        ...sessions.lastSyncDiagnostics,
      };
      const diagPromise = Promise.all([
        hostPromptHashPromise,
        toolsHashPromise,
        promptComparable ? previousPrompt.hostPromptHash : Promise.resolve(undefined),
        promptComparable ? previousPrompt.toolsHash : Promise.resolve(undefined),
      ])
        .then(([hostPromptHash, toolsHash, previousHostPromptHash, previousToolsHash]) => {
          diagDump('cache_query', {
            ...cacheQueryBase,
            hostPromptHash,
            toolsHash,
            hostPromptChanged: promptComparable && previousHostPromptHash !== hostPromptHash,
            toolsChanged: promptComparable && previousToolsHash !== toolsHash,
          });
        })
        .catch((error) => debug('provider: cache_query diagnostic failed', error));
      pendingCacheDiags.set(queryCtx, diagPromise);
      promptHistory.set(sessions, {
        owner: options?.sessionId,
        cwd,
        model: model.id,
        hostPromptHash: hostPromptHashPromise,
        toolsHash: toolsHashPromise,
        startedAt,
        hostPromptLines,
        toolKeys,
      });

      diagDump('query_spawn', { messageCount: context.messages.length, activeQueries: activeQueryContexts.size + 1 });
      bindSignal(options?.signal);
      if (queryCtx.released) return;
      if (options?.poBeforeSend) {
        const commit = await options.poBeforeSend();
        if (queryCtx.released || options.signal?.aborted || queryCtx.currentPiStream !== stream) return;
        commit();
      }
      sdkQuery = runtime.queryFn({ prompt, options: queryOptions });
      queryCtx.activeQuery = sdkQuery;
      activeQueryContexts.add(queryCtx);
      if (queryCtx.released) return;
      void Promise.all([
        consumeQuery(sdkQuery, customToolNameToPi, model, () => queryCtx.released, queryCtx, {
          notify: (message, level) => runtime.ui?.notify(message, level),
        }),
        diagPromise,
      ])
        .then(
          ([{ capturedSessionId }]) => finish('stop', undefined, capturedSessionId),
          (error) => finish('error', error),
        )
        .catch((error) => debug('provider: terminal callback failed', error));
    }
  }
  return Object.assign(streamClaudeAgentSdk, { releaseStaleQueries, shutdownSession, resetSession, abortRun });
}
