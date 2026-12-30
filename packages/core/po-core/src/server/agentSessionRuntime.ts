import { PoProtocolError } from '@agimon-ai/po-contract';
import { type Context } from '@agimon-ai/po-contract/context';
import { OperationCancelledError } from '@agimon-ai/po-logsink/telemetry/core';

import {
  normalizeSessionGroups,
  type SessionMessageArgs,
  type RewindResult,
  type SessionStateInfo,
  type SessionCommand,
  type ModelRef,
  type ThinkingLevel,
} from '../exports/sessionProtocol';
import type { HumanActor } from '../schemas/humanIdentity';
import { observe } from '../services/serverTelemetry';
import {
  durableTranscriptLane,
  findNewestDurableEntry,
  readActivityRun,
  readGroupedTranscriptPage,
  readTranscriptItems,
  readTranscriptPage,
} from '../services/transcriptPages';
import type { DirectHarnessFrame } from '../types/server/directHarnessRuntime';
import { requireAssistant } from './agentSessionAccess';
import { createAgentSessionCompactMethods } from './agentSessionRuntimeCompact';
import { createAgentSessionRuntimeState, createAgentSessionPublisher } from './agentSessionRuntimeLive';
import { createAgentSessionPromptMethods } from './agentSessionRuntimePrompt';
import {
  STOP_ALL_OPERATION,
  interactiveSender,
  sessionStats,
  type TerminateBox,
  bindRuntimeExit,
  type AgentSessionRuntimeOptions,
  type AgentSessionRuntime,
} from './agentSessionRuntimeSupport';
import { classifyProtocolError } from './classifyProtocolError';
import { switchModelSettings } from './sessionModelSwitch';

export { STOP_ALL_OPERATION } from './agentSessionRuntimeSupport';

export function createAgentSessionRuntime(options: AgentSessionRuntimeOptions): AgentSessionRuntime {
  const ctx = createAgentSessionRuntimeState(options);
  const { presentation, state, resultEntries, promptFailures, pendingResults } = ctx;
  const publisher = createAgentSessionPublisher(ctx);
  const { present, rejectSettlers, onPresentationFrame, requireLive, guardContext, messageArgs, hydrate } = publisher;
  void options.runtime
    .readState()
    .then((runtimeState) => {
      if (!ctx.disposed) {
        const current = state.value;
        const fastMode = runtimeState.fastMode === true;
        const locked = runtimeState.agentLocked === true;
        if (current.snapshot.fastMode !== fastMode || current.snapshot.locked !== locked)
          state.replace({ ...current, snapshot: { ...current.snapshot, fastMode, locked } });
      }
    })
    .catch((error) => {
      if (!ctx.disposed) present({ type: 'error', error: String(error) });
    });
  const subscribePresentation =
    options.onPresentationFrame ??
    ((listener: (frame: DirectHarnessFrame) => void) => options.runtime.onPresentationFrame(listener));
  const unsubscribePresentation = subscribePresentation(onPresentationFrame);

  const historyReader = () => ({
    sessionId: options.runtime.sessionId,
    laneName: options.runtime.laneName,
    lane: durableTranscriptLane(
      (query, limit, cursor, scanContext) => options.runtime.scanEntries(query, limit, cursor, scanContext),
      (readContext) => options.runtime.readIdentities(readContext),
    ),
  });
  const coordinator = options.runtime.settingsSwitch;
  const publishSwitch = (settingsSwitch: import('../schemas/sessionSwitch').SessionSwitchStatus) => {
    if (!ctx.disposed) present({ type: 'settings_switch', settingsSwitch });
  };
  const initialSwitch = coordinator?.current();
  if (initialSwitch) publishSwitch(initialSwitch);
  const unsubscribeSwitch = coordinator?.subscribe(publishSwitch);

  const exitBox: TerminateBox = {};
  const terminate = (error: Error): void => {
    if (ctx.disposed) return;
    ctx.disposed = true;
    exitBox.current = undefined;
    for (const fail of promptFailures) fail(error);
    promptFailures.clear();
    rejectSettlers(error);
    unsubscribePresentation();
    unsubscribeSwitch?.();
    clearTimeout(ctx.liveCooldown);
    ctx.liveCooldown = undefined;
    ctx.pendingMessage = undefined;
    pendingResults.clear();
    resultEntries.clear();
    state.replace({ snapshot: state.value.snapshot, presentation: presentation.clear() });
  };
  exitBox.current = terminate;
  bindRuntimeExit(options.runtime.exited, exitBox);

  const recordPage = (started: number, page: { phase: string; format?: string; count: number; bytes: number }) => {
    if (!options.telemetry) return;
    observe(
      options.telemetry.recordDebug('po_server.transcript_page', {
        session_id: options.sessionId,
        ...page,
        duration_ms: performance.now() - started,
      }),
    );
  };

  return {
    state,
    async readTranscriptPage(args, context) {
      guardContext(context);
      if (args.threadId !== undefined) {
        if (!options.readThreadTranscript) throw new Error('Child transcript reader is unavailable');
        return options.readThreadTranscript(args.threadId, args, context);
      }
      const generation = ctx.historyGeneration;
      const revision = state.value.presentation?.revision ?? 0;
      const started = performance.now();
      let bytes = 0;
      const page = await readTranscriptPage(
        {
          sessionId: options.runtime.sessionId,
          laneName: options.runtime.laneName,
          lane: durableTranscriptLane(
            (query, limit, cursor, scanContext) => options.runtime.scanEntries(query, limit, cursor, scanContext),
            (readContext) => options.runtime.readIdentities(readContext),
          ),
          onPageBytes: (pageBytes) => {
            bytes = pageBytes;
          },
        },
        args,
        generation,
        context,
      );
      recordPage(started, {
        phase: args.entryId !== undefined ? 'entry' : (args.direction ?? 'latest'),
        count: page.entries.length,
        bytes,
      });
      if (generation !== ctx.historyGeneration) throw new Error('STALE_TRANSCRIPT_CURSOR');
      return { ...page, revision };
    },
    async readGroupedTranscriptPage(args, context) {
      guardContext(context);
      const generation = ctx.historyGeneration;
      const revision = state.value.presentation?.revision ?? 0;
      const started = performance.now();
      let bytes = 0;
      const page = await readGroupedTranscriptPage(
        {
          sessionId: options.runtime.sessionId,
          laneName: options.runtime.laneName,
          lane: durableTranscriptLane(
            (query, limit, cursor, scanContext) => options.runtime.scanEntries(query, limit, cursor, scanContext),
            (readContext) => options.runtime.readIdentities(readContext),
          ),
          onPageBytes: (pageBytes) => {
            bytes = pageBytes;
          },
        },
        args,
        generation,
        context,
      );
      recordPage(started, { phase: args.direction ?? 'latest', format: 'grouped-v1', count: page.items.length, bytes });
      if (generation !== ctx.historyGeneration) throw new Error('STALE_TRANSCRIPT_CURSOR');
      return { ...page, revision };
    },
    async readTranscriptItems(args, context) {
      guardContext(context);
      const generation = ctx.historyGeneration;
      const revision = state.value.presentation?.revision ?? 0;
      const started = performance.now();
      let bytes = 0;
      const page = await readTranscriptItems(
        { ...historyReader(), onPageBytes: (pageBytes) => (bytes = pageBytes) },
        args,
        generation,
        context,
      );
      recordPage(started, { phase: args.direction ?? 'latest', format: 'items-v1', count: page.items.length, bytes });
      if (generation !== ctx.historyGeneration) throw new Error('STALE_TRANSCRIPT_CURSOR');
      return { ...page, revision };
    },
    async readActivityRun(args, context) {
      guardContext(context);
      const generation = ctx.historyGeneration;
      const page = await readActivityRun(historyReader(), args, generation, context);
      if (generation !== ctx.historyGeneration) throw new Error('STALE_TRANSCRIPT_CURSOR');
      return page;
    },
    initialize() {
      ctx.initializing ??= hydrate().catch((error: unknown) => {
        ctx.initializing = undefined;
        throw error instanceof Error ? error : new Error(String(error), { cause: error });
      });
      return ctx.initializing;
    },
    ...createAgentSessionPromptMethods(ctx, publisher),
    async steer(text: string | SessionMessageArgs, context: Context, actor?: HumanActor) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      requireLive();
      const args = messageArgs(text);
      let target: string | undefined;
      if (actor && (actor.kind === 'member' || options.runtime.assistantParticipation)) {
        const { operation } = await options.runtime.readLifecycle();
        if (operation?.kind !== 'run' || operation.status !== 'open') {
          const reason = 'steer_requires_target_operation';
          throw new PoProtocolError({ code: 'conflict', message: reason, reason });
        }
        target = operation.id;
        guardContext(context);
      }
      if (typeof text !== 'string' && text.displayedRevisions)
        await options.runtime.steer(args.message, args.images, target, actor, text.displayedRevisions);
      else if (actor) await options.runtime.steer(args.message, args.images, target, actor);
      else await options.runtime.steer(args.message, args.images);
    },
    async abort() {
      requireLive();
      const pending = coordinator?.current();
      const { operation } = await options.runtime.readLifecycle();
      if (operation) await options.runtime.abort(operation.id);
      else if (
        pending &&
        (pending.phase === 'waiting' || pending.phase === 'compacting') &&
        coordinator?.current()?.id === pending.id
      )
        coordinator.cancel();
    },
    async abortOperation(args) {
      requireLive();
      if (!args || typeof args.operationId !== 'string' || !args.operationId)
        throw new Error('Invalid operation identity');
      if (args.operationId === STOP_ALL_OPERATION) {
        // Stop all is tunneled over abortOperation so the po.session@1 fingerprint stays unchanged (D1).
        const pending = coordinator?.current();
        await options.runtime.abort((await options.runtime.readLifecycle()).operation?.id, 'all');
        if (coordinator?.current()?.id === pending?.id) coordinator?.cancel();
        await options.onStopAll?.();
        return;
      }
      await options.runtime.abort(args.operationId);
    },
    async setModel(model, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (!model || typeof model.provider !== 'string' || typeof model.id !== 'string')
        throw new Error('Invalid model');
      await switchModelSettings(options.runtime, { model }, 'session.setModel', requireLive);
    },
    async setFastMode(enabled, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (typeof enabled !== 'boolean') throw new Error('Invalid fast mode');
      const admitted = await switchModelSettings(
        options.runtime,
        { fast: enabled },
        'session.setFastMode',
        requireLive,
      );
      if (admitted) return;
      const current = state.value;
      if (current.snapshot.fastMode !== enabled)
        state.replace({ ...current, snapshot: { ...current.snapshot, fastMode: enabled } });
    },
    async setAgentLock(locked, context) {
      guardContext(context);
      if (typeof locked !== 'boolean') throw new Error('Invalid agent lock');
      await options.runtime.setAgentLock(locked);
      const current = state.value;
      if (current.snapshot.locked !== locked) state.replace({ ...current, snapshot: { ...current.snapshot, locked } });
    },
    async setThinking(thinkingLevel, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (!['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(thinkingLevel))
        throw new Error('Invalid thinking level');
      await switchModelSettings(options.runtime, { thinkingLevel }, 'session.setThinking', requireLive);
    },
    async followUp(args, context, actor) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      const message = messageArgs(args);
      await options.runtime.followUp(
        message.message,
        message.images,
        ...interactiveSender(actor, args.displayedRevisions),
      );
    },
    async enqueueAutomatic(args, context, actor) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      const message = messageArgs(args);
      return options.runtime.enqueueAutomatic(
        message.message,
        message.images,
        ...interactiveSender(actor, args.displayedRevisions),
      );
    },
    async submitDelivery(request, actorKey, context, actor) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (typeof options.runtime.submitDelivery !== 'function')
        throw new Error('Durable delivery receipts are unavailable on this session runtime.');
      return options.runtime.submitDelivery(request, actorKey, actor);
    },
    async lookupPromptReceipt(clientRequestId, actorKey, context) {
      guardContext(context);
      return options.runtime.lookupPromptReceipt?.(clientRequestId, actorKey);
    },
    async lookupDeliveryReceipt(request, actorKey, context) {
      guardContext(context);
      if (typeof options.runtime.lookupDeliveryReceipt !== 'function')
        throw new Error('Durable delivery receipts are unavailable on this session runtime.');
      return options.runtime.lookupDeliveryReceipt(request, actorKey);
    },
    async removeQueued(args, context) {
      guardContext(context);
      if (!args || typeof args.id !== 'string' || !args.id) throw new Error('Invalid queue identity');
      return options.runtime.removeQueued(args.id);
    },
    async promoteQueued(args, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (
        !args ||
        typeof args.id !== 'string' ||
        !args.id ||
        (args.operationId !== undefined && (typeof args.operationId !== 'string' || !args.operationId))
      )
        throw new Error('Invalid queue promotion');
      return options.runtime.promoteQueued(
        args.id,
        args.operationId,
        ...(args.displayedRevisions ? ([args.displayedRevisions] as const) : []),
      );
    },
    async resumeQueue(context, actor) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime);
      guardContext(context);
      if (actor) await options.runtime.resumeQueue(actor);
      else await options.runtime.resumeQueue();
    },
    async clearQueue(context) {
      guardContext(context);
      return options.runtime.clearQueue();
    },
    async rewind(args, context) {
      if (options.runtime.assistantParticipation) await requireAssistant(options.runtime, args.summarize !== true);
      guardContext(context);
      if (!args || typeof args.itemId !== 'string' || !args.itemId) throw new Error('Invalid rewind identity');
      const entry = await findNewestDurableEntry(
        options.runtime.scanEntries.bind(options.runtime),
        context,
        (candidate) => {
          if (candidate.type !== 'message' || typeof candidate.id !== 'string') return false;
          const message = candidate.message;
          if (!message || typeof message !== 'object' || Array.isArray(message)) return false;
          const record = message as unknown as Record<string, unknown>;
          return (
            candidate.id === args.itemId ||
            record.id === args.itemId ||
            (record.role === 'user' &&
              typeof record.timestamp === 'number' &&
              args.itemId === `user-${record.timestamp}`)
          );
        },
      );
      if (!entry) throw new Error('The selected message is not in the active session tree.');
      const result = await options.runtime.navigateTree(entry.id, {
        ...(args.summarize === undefined ? {} : { summarize: args.summarize }),
        ...(args.customInstructions === undefined ? {} : { customInstructions: args.customInstructions }),
        ...(args.replaceInstructions === undefined ? {} : { replaceInstructions: args.replaceInstructions }),
        ...(args.label === undefined ? {} : { label: args.label }),
      });
      if (!result.cancelled) await hydrate();
      const rewound = result as RewindResult;
      if (rewound.cancelled || rewound.editorText !== undefined) return rewound;
      const editorText = rewoundUserText((entry as { message?: unknown }).message);
      return editorText === undefined ? rewound : { ...rewound, editorText };
    },
    async extensionUiResponse(response, context) {
      guardContext(context);
      if (
        !response ||
        typeof response.id !== 'string' ||
        !response.id ||
        !(
          ('value' in response && typeof response.value === 'string') ||
          ('confirmed' in response && typeof response.confirmed === 'boolean') ||
          ('cancelled' in response && response.cancelled === true)
        )
      )
        throw new Error('Invalid extension UI response');
      if (response.id.startsWith('settings-switch:')) {
        const change = coordinator?.current();
        if (!coordinator || !change || response.id !== 'settings-switch:' + change.id || change.phase !== 'failed')
          throw new Error('Settings switch is not retryable');
        // Dismiss is tunneled as a cancelled response so the po.session@1 fingerprint stays unchanged.
        if ('cancelled' in response && response.cancelled === true) {
          await coordinator.dismiss?.(change.id);
          return;
        }
        if (!change.retryable || !('confirmed' in response) || response.confirmed !== true)
          throw new Error('Settings switch is not retryable');
        await requireAssistant(options.runtime);
        await coordinator.retry(change.id);
        return;
      }
      if (!options.respondToExtensionUi?.({ ...response, type: 'extension_ui_response' }))
        throw new Error(`No pending extension UI request: ${response.id}`);
      present({ type: 'extension_ui_answered', id: response.id });
    },
    async getState(context) {
      guardContext(context);
      const runtimeState = await options.runtime.readState();
      return { ...runtimeState, fastMode: runtimeState.fastMode === true } as unknown as SessionStateInfo;
    },
    async getSessionStats(context) {
      guardContext(context);
      return sessionStats(options.runtime, options.sessionId);
    },
    async getCommands(context) {
      // A mirror can request commands before headless selection finishes installing.
      const delays = [50, 100, 200, 400, 800];
      for (let attempt = 0; ; attempt++) {
        guardContext(context);
        try {
          return options.runtime
            .listCommands()
            .map(({ name, description }): SessionCommand => ({ name, description, source: 'extension' }));
        } catch (error) {
          const delay = delays[attempt];
          if (delay === undefined || classifyProtocolError(error) !== 'not_ready') throw error;
          await new Promise<void>((resolve) => setTimeout(resolve, delay));
        }
      }
    },
    async getAvailableModels(context) {
      guardContext(context);
      return (await options.runtime.availableModels()).map((model) => ({
        provider: model.provider,
        id: model.id,
        ...(typeof model.name === 'string' && model.name ? { name: model.name } : {}),
        ...(typeof model.reasoning === 'boolean' ? { reasoning: model.reasoning } : {}),
      })) as ModelRef[];
    },
    async getAvailableThinkingLevels(context) {
      guardContext(context);
      return (await options.runtime.availableThinkingLevels()) as ThinkingLevel[];
    },
    ...createAgentSessionCompactMethods(ctx, publisher),
    async setName(name, context) {
      guardContext(context);
      if (typeof name !== 'string' || name.length > 256) throw new Error('Invalid session name');
      await options.runtime.setName(name);
    },
    async setGroups(groups, context) {
      guardContext(context);
      await options.runtime.setGroups(normalizeSessionGroups(groups));
    },
    async dispose() {
      terminate(new OperationCancelledError({ cause: new Error('The session runtime is disposed') }));
    },
  };
}

/**
 * The raw text a rewound user input carried, so the client can restore it to the composer.
 * Composer notes stay in place; stripping them is the client's concern.
 */
function rewoundUserText(message: unknown): string | undefined {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return undefined;
  const record = message as Record<string, unknown>;
  if (record.role !== 'user' && record.customType !== 'po-input') return undefined;
  const content = record.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  const parts = content.flatMap((part: unknown) =>
    part &&
    typeof part === 'object' &&
    (part as Record<string, unknown>).type === 'text' &&
    typeof (part as Record<string, unknown>).text === 'string'
      ? [(part as { text: string }).text]
      : [],
  );
  return parts.length > 0 ? parts.join('\n') : undefined;
}
