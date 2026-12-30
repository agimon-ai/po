import { createLiveValue } from '@agimon-ai/po-contract';
import { type Context } from '@agimon-ai/po-contract/context';
import { Deferred, Exit } from 'effect';

import { SETTLEMENT_PREFIX } from '../constants/agentSettled';
import type { PoBoundaryFailure } from '../dataTypes/effectBoundaryErrors';
import {
  type SessionMessageArgs,
  type SessionServiceState,
  type SessionLive,
  type SessionLiveTool,
  type SessionLifecycle,
} from '../exports/sessionProtocol';
import { poBoundaryFailure, runPoBoundaryPromise } from '../schemas/effectBoundary';
import { canonicalLocale } from '../schemas/locale';
import { isColorScheme } from '../schemas/personColorScheme';
import { isTimeZone } from '../schemas/personTimeZone';
import { observe } from '../services/serverTelemetry';
import { createSessionPresentation } from '../services/sessionPresentation';
import {
  entryPosition,
  referenceEntryImages,
  referenceMessageImages,
  transcriptCursor,
} from '../services/transcriptPages';
import type { DirectHarnessFrame } from '../types/server/directHarnessRuntime';
import {
  SETTLED,
  PROMPT_LATENCY_EVENT,
  LIVE_PHASES,
  LIVE_WRITE_INTERVAL_MS,
  liveMessage,
  jsonCopy,
  liveResult,
  type PromptLatency,
  hasVisibleText,
  type AgentSessionRuntimeOptions,
} from './agentSessionRuntimeSupport';
import { recordLogicalSessionPublish } from './wireMetrics';

// Settlement is an internal stop/teardown fence, not an operation a client can steer.
function clientLifecycle(lifecycle: SessionLifecycle): SessionLifecycle {
  return lifecycle.operation?.id.startsWith(SETTLEMENT_PREFIX) ? { ...lifecycle, operation: null } : lifecycle;
}

/** The closure state shared by every piece of one agent session runtime. */
export interface AgentSessionRuntimeState {
  readonly options: AgentSessionRuntimeOptions;
  readonly presentation: ReturnType<typeof createSessionPresentation>;
  historyGeneration: number;
  readonly state: ReturnType<typeof createLiveValue<SessionServiceState>>;
  // turn_end repeats the turn's saved tool results; each tool_execution_end names the entry its result was saved in.
  readonly resultEntries: Map<string, string>;
  readonly settlers: Set<{ resolve(): void; reject(error: Error): void }>;
  readonly promptFailures: Set<(error: Error) => void>;
  promptLatency: PromptLatency | undefined;
  lastToolResultAt: number | undefined;
  assistantMessageStartedAt: number | undefined;
  disposed: boolean;
  // Streaming partials are whole values, so only the newest of each survives a throttle window.
  cachedSnapshotRef: SessionServiceState['snapshot'] | undefined;
  cachedSnapshotBytes: number;
  cachedLiveRef: SessionServiceState['live'] | undefined;
  cachedLiveBytes: number;
  pendingMessage: SessionLive['message'];
  readonly pendingResults: Map<string, NonNullable<SessionLiveTool['partialResult']>>;
  liveCooldown: ReturnType<typeof setTimeout> | undefined;
  initializing: Promise<void> | undefined;
}

export type AgentSessionPublisher = ReturnType<typeof createAgentSessionPublisher>;

/** Builds the shared state in the order the runtime first declared it. */
export function createAgentSessionRuntimeState(options: AgentSessionRuntimeOptions): AgentSessionRuntimeState {
  return {
    options,
    presentation: createSessionPresentation(),
    historyGeneration: 0,
    state: createLiveValue<SessionServiceState>({
      snapshot: { fastMode: false, locked: false },
      presentation: { revision: 0, dropped: 0, events: [], projections: [] },
    }),
    resultEntries: new Map<string, string>(),
    settlers: new Set<{ resolve(): void; reject(error: Error): void }>(),
    promptFailures: new Set<(error: Error) => void>(),
    promptLatency: undefined,
    lastToolResultAt: undefined,
    assistantMessageStartedAt: undefined,
    disposed: false,
    cachedSnapshotRef: undefined,
    cachedSnapshotBytes: 0,
    cachedLiveRef: undefined,
    cachedLiveBytes: 0,
    pendingMessage: undefined,
    pendingResults: new Map<string, NonNullable<SessionLiveTool['partialResult']>>(),
    liveCooldown: undefined,
    initializing: undefined,
  };
}

export function createAgentSessionPublisher(ctx: AgentSessionRuntimeState) {
  const { options, presentation, state, resultEntries, settlers, pendingResults } = ctx;
  const present = (frame: Record<string, unknown>): void => {
    if (frame.type === 'fast_mode_changed' && typeof frame.enabled === 'boolean') {
      const current = state.value;
      if (current.snapshot.fastMode !== frame.enabled)
        state.replace({ ...current, snapshot: { ...current.snapshot, fastMode: frame.enabled } });
    }
    if (frame.type === 'agent_lock_changed' && typeof frame.locked === 'boolean') {
      const current = state.value;
      if (current.snapshot.locked !== frame.locked)
        state.replace({ ...current, snapshot: { ...current.snapshot, locked: frame.locked } });
    }
    const entry = frame.entry as { id?: string; seq?: number } | undefined;
    if (frame.type === 'entry_appended' && typeof entry?.seq === 'number')
      frame = {
        ...frame,
        entry: referenceEntryImages(frame.entry),
        transcriptCursor: transcriptCursor(
          options.sessionId,
          options.runtime.laneName,
          ctx.historyGeneration,
          entry.seq,
          typeof entry.id === 'string' ? entryPosition({ id: entry.id } as { id: string } as never) : undefined,
        ),
      };
    // Clients get each saved image by reference and read it on demand; the harness and model keep the data.
    if (typeof frame.entryId === 'string') {
      const entryId = frame.entryId;
      if (frame.type === 'message_start' || frame.type === 'message_end') {
        const message = referenceMessageImages(entryId, frame.message);
        if (message !== frame.message) frame = { ...frame, message };
      }
      if (frame.type === 'tool_execution_end') {
        if (typeof frame.toolCallId === 'string') resultEntries.set(frame.toolCallId, entryId);
        const result = referenceMessageImages(entryId, frame.result);
        if (result !== frame.result) frame = { ...frame, result };
      }
    }
    if (frame.type === 'turn_end' && Array.isArray(frame.toolResults)) {
      const toolResults = frame.toolResults.map((result: { toolCallId?: unknown }) => {
        const entryId = resultEntries.get(String(result?.toolCallId));
        return entryId === undefined ? result : referenceMessageImages(entryId, result);
      });
      resultEntries.clear();
      frame = { ...frame, toolResults };
    }
    const next = presentation.record(frame);
    if (next) state.replace({ ...state.value, presentation: next });
  };
  // Response phases belong to the one prompt that owns `promptLatency`; accepted, failed and cancelled use each call's own record.
  const reportPromptLatency = (phase: string, active = ctx.promptLatency): void => {
    if (active === undefined || active.reported.has(phase) || options.telemetry === undefined) return;
    const now = Date.now();
    active.reported.add(phase);
    observe(
      options.telemetry.recordDebug(PROMPT_LATENCY_EVENT, {
        session_id: options.sessionId,
        phase,
        duration_ms: now - active.startedAt,
        stage_duration_ms: now - active.lastStageAt,
      }),
    );
    active.lastStageAt = now;
  };
  const rejectSettlers = (error: Error): void => {
    for (const waiter of settlers) waiter.reject(error);
    settlers.clear();
  };

  // Streaming partials are whole values, so only the newest of each survives a throttle window.
  const utf8Encoder = new TextEncoder();
  const recordLogicalPublish = (durationMs: number): void => {
    const current = state.value;
    if (current.snapshot !== ctx.cachedSnapshotRef) {
      ctx.cachedSnapshotRef = current.snapshot;
      ctx.cachedSnapshotBytes = utf8Encoder.encode(JSON.stringify(current.snapshot)).byteLength;
    }
    if (current.live !== ctx.cachedLiveRef) {
      ctx.cachedLiveRef = current.live;
      ctx.cachedLiveBytes =
        current.live === undefined ? 0 : utf8Encoder.encode(JSON.stringify(current.live)).byteLength;
    }
    recordLogicalSessionPublish({
      snapshotBytes: ctx.cachedSnapshotBytes,
      presentationBytes: presentation.metrics().totalBytes,
      liveBytes: ctx.cachedLiveBytes,
      durationMs,
    });
  };
  const flushLive = (): void => {
    if (ctx.pendingMessage === undefined && pendingResults.size === 0) return;
    const flushStartedAt = performance.now();
    const message = ctx.pendingMessage;
    const results = [...pendingResults];
    ctx.pendingMessage = undefined;
    pendingResults.clear();
    const current = state.value;
    const prevLive = current.live ?? { phase: 'turn' as const, tools: {} };
    let nextTools = prevLive.tools;
    let toolsChanged = false;
    for (const [toolCallId, partialResult] of results) {
      const existing = nextTools[toolCallId];
      if (existing) {
        if (!toolsChanged) {
          nextTools = { ...nextTools };
          toolsChanged = true;
        }
        nextTools[toolCallId] = { ...existing, partialResult };
      }
    }
    const nextLive: SessionLive = {
      ...prevLive,
      ...(message ? { message } : {}),
      tools: nextTools,
    };
    state.replace({ ...current, live: nextLive });
    recordLogicalPublish(performance.now() - flushStartedAt);
  };
  const coolLive = (): void => {
    ctx.liveCooldown = undefined;
    if (ctx.pendingMessage !== undefined || pendingResults.size > 0) throttleLive();
  };
  // The first partial in a window writes at once; the rest land together when it closes.
  const throttleLive = (): void => {
    if (ctx.liveCooldown !== undefined) return;
    flushLive();
    ctx.liveCooldown = setTimeout(coolLive, LIVE_WRITE_INTERVAL_MS);
  };

  // Runs last for each frame: a frame that is not strict JSON fails only its own live write.
  const updateLive = (frame: DirectHarnessFrame, role: unknown): void => {
    const replaceLive = (nextLive: SessionLive | undefined): void => {
      const current = state.value;
      if (nextLive === undefined) {
        if (current.live === undefined) return;
        const { live: _removed, ...rest } = current;
        state.replace(rest);
        return;
      }
      state.replace({ ...current, live: nextLive });
    };
    const phase = LIVE_PHASES.get(frame.type);
    const live = state.value.live;
    const toolCallId = typeof frame.toolCallId === 'string' ? frame.toolCallId : '';
    if (phase === 'idle') {
      if (live) replaceLive(undefined);
    } else if (phase !== undefined) {
      const base = live ?? { phase: 'turn' as const, tools: {} };
      if (base.phase !== phase || live === undefined) replaceLive({ ...base, phase });
    } else if (frame.type === 'message_update' && role === 'assistant') {
      ctx.pendingMessage = liveMessage(frame.message as Record<string, unknown>);
      throttleLive();
    } else if (frame.type === 'message_start' && role === 'assistant') {
      const message = liveMessage(frame.message as Record<string, unknown>);
      const base = live ?? { phase: 'turn' as const, tools: {} };
      replaceLive({ ...base, message });
    } else if (frame.type === 'message_end' && role === 'assistant') {
      if (live?.message) {
        const { message: _removed, ...rest } = live;
        replaceLive(rest);
      }
    } else if (frame.type === 'tool_execution_start' && toolCallId) {
      const tool: SessionLiveTool = {
        toolCallId,
        toolName: typeof frame.toolName === 'string' ? frame.toolName : '',
        args: jsonCopy(frame.args ?? null),
      };
      const base = live ?? { phase: 'turn' as const, tools: {} };
      replaceLive({ ...base, tools: { ...base.tools, [toolCallId]: tool } });
    } else if (frame.type === 'tool_execution_update' && live?.tools[toolCallId]) {
      pendingResults.set(toolCallId, liveResult((frame.partialResult ?? {}) as Record<string, unknown>));
      throttleLive();
    } else if (frame.type === 'tool_execution_end' && live?.tools[toolCallId]) {
      const { [toolCallId]: _removed, ...remainingTools } = live.tools;
      replaceLive({ ...live, tools: remainingTools });
    }
  };
  const onPresentationFrame = (frame: DirectHarnessFrame): void => {
    if (ctx.disposed) return;
    // Whatever streamed before this frame lands first, so clients see live writes in frame order.
    if (frame.type !== 'message_update' && frame.type !== 'tool_execution_update') flushLive();
    const message =
      typeof frame.message === 'object' && frame.message !== null
        ? (frame.message as { role?: unknown; content?: unknown })
        : undefined;
    if (frame.type === 'message_end' && message?.role === 'toolResult') ctx.lastToolResultAt = Date.now();
    if (frame.type === 'message_start' && message?.role === 'assistant') {
      const now = Date.now();
      ctx.assistantMessageStartedAt = now;
      if (ctx.lastToolResultAt !== undefined && options.telemetry) {
        observe(
          options.telemetry.recordDebug('po_server.tool_result_to_response', {
            session_id: options.sessionId,
            duration_ms: now - ctx.lastToolResultAt,
          }),
        );
      }
      ctx.lastToolResultAt = undefined;
    }
    if (frame.type === 'message_end' && message?.role === 'assistant') {
      if (ctx.assistantMessageStartedAt !== undefined && options.telemetry)
        observe(
          options.telemetry.recordDebug('po_server.assistant_message', {
            session_id: options.sessionId,
            duration_ms: Date.now() - ctx.assistantMessageStartedAt,
          }),
        );
      ctx.assistantMessageStartedAt = undefined;
    }
    if (frame.type === 'agent_start') reportPromptLatency('agent_started');
    else if (message?.role === 'assistant' && ctx.promptLatency !== undefined && !ctx.promptLatency.responseEnded) {
      if (frame.type === 'message_start') reportPromptLatency('response_started');
      else if (frame.type === 'message_update' && hasVisibleText(message)) reportPromptLatency('first_response');
      else if (frame.type === 'message_end') {
        reportPromptLatency('response_completed');
        ctx.promptLatency.responseEnded = true;
      }
    }
    const presentStartedAt = performance.now();
    if (frame.type === 'lifecycle_update' && frame.lifecycle !== undefined) {
      const lifecycle = clientLifecycle(frame.lifecycle as SessionLifecycle);
      if (lifecycle !== frame.lifecycle) frame = { ...frame, lifecycle };
      const current = state.value;
      if ((current.snapshot.lifecycle?.revision ?? -1) <= lifecycle.revision)
        state.replace({ ...current, snapshot: { ...current.snapshot, lifecycle } });
    }
    if (frame.type === 'navigation_end') ctx.historyGeneration += 1;
    present(frame);
    const presentDurationMs = performance.now() - presentStartedAt;
    if (options.telemetry && (presentDurationMs >= 50 || frame.type === SETTLED))
      observe(
        options.telemetry.recordDebug('po_server.presentation_frame', {
          session_id: options.sessionId,
          'frame.type': frame.type,
          phase: 'publish',
          duration_ms: presentDurationMs,
        }),
      );
    if (frame.type === SETTLED) {
      ctx.lastToolResultAt = undefined;
      ctx.assistantMessageStartedAt = undefined;
      reportPromptLatency('settled');
      ctx.promptLatency = undefined;
      const waiting = [...settlers];
      settlers.clear();
      for (const settle of waiting) settle.resolve();
    }
    updateLive(frame, message?.role);
    recordLogicalPublish(performance.now() - presentStartedAt);
  };
  const requireLive = (): void => {
    if (ctx.disposed) throw new Error('The session runtime is disposed');
  };
  const guardContext = (context: Context): void => {
    requireLive();
    context.abortSignal?.throwIfAborted();
  };
  const awaitSettled = (): { promise: Promise<void>; resolve(): void; reject(error: Error): void } => {
    const deferred = Deferred.makeUnsafe<void, PoBoundaryFailure>();
    const waiter = {
      resolve: () => {
        settlers.delete(waiter);
        Deferred.doneUnsafe(deferred, Exit.void);
      },
      reject: (error: Error) => {
        settlers.delete(waiter);
        Deferred.doneUnsafe(deferred, Exit.fail(poBoundaryFailure(error)));
      },
    };
    settlers.add(waiter);
    return {
      promise: runPoBoundaryPromise(Deferred.await(deferred)),
      resolve: waiter.resolve,
      reject: waiter.reject,
    };
  };
  const messageArgs = (
    input: string | SessionMessageArgs,
  ): { message: string; images?: SessionMessageArgs['images']; requestId?: string } => {
    const args = typeof input === 'string' ? { text: input } : input;
    if (!args || typeof args.text !== 'string') throw new Error('Prompt message must be a string');
    if (
      args.images !== undefined &&
      (!Array.isArray(args.images) ||
        !args.images.every(
          (image) => image?.type === 'image' && typeof image.data === 'string' && typeof image.mimeType === 'string',
        ))
    )
      throw new Error('Invalid message images');
    // A bad zone name is a client quirk, not a reason to refuse the person's message.
    if (isTimeZone(args.timeZone)) options.onDeviceTimeZone?.(args.timeZone);
    const locale = canonicalLocale(args.locale);
    if (locale !== undefined) options.onDeviceLocale?.(locale);
    if (isColorScheme(args.colorScheme)) options.onDeviceColorScheme?.(args.colorScheme);
    // Optional client requestId (extra key on po.session@1 args, fingerprint unchanged); reused on retry.
    const requestId = (args as { requestId?: unknown }).requestId;
    if (requestId !== undefined && (typeof requestId !== 'string' || !requestId || requestId.length > 200))
      throw new Error('Invalid prompt requestId');
    return {
      message: args.text,
      ...(args.images === undefined ? {} : { images: args.images }),
      ...(requestId === undefined ? {} : { requestId }),
    };
  };
  const hydrate = async (): Promise<void> => {
    const before = state.value.snapshot.lifecycle;
    const lifecycle = clientLifecycle(await options.runtime.readLifecycle());
    if (ctx.disposed) return;
    const current = state.value;
    // Hook and run transitions need not change the queue revision. A live update wins a tie.
    const latest = current.snapshot.lifecycle;
    const nextSnapshot =
      !latest || latest.revision < lifecycle.revision || (latest === before && latest.revision === lifecycle.revision)
        ? { ...current.snapshot, lifecycle }
        : current.snapshot;
    state.replace({ ...current, snapshot: nextSnapshot, presentation: presentation.resetCustomEntries() });
  };

  return {
    present,
    reportPromptLatency,
    rejectSettlers,
    recordLogicalPublish,
    flushLive,
    throttleLive,
    updateLive,
    onPresentationFrame,
    requireLive,
    guardContext,
    awaitSettled,
    messageArgs,
    hydrate,
  };
}
