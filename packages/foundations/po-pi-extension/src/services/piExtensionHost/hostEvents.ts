import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { contextTokensOf, servedWindowOf } from '@agimon-ai/po-core/piExtensionSupport';
import type { HarnessEvent } from '@agimon-ai/po-core/piExtensionSupport';
import type { Message } from '@earendil-works/pi-ai';
import { type CompactionEntry, type BoundaryContextPreview } from '@earendil-works/pi-coding-agent';

import { toPiSessionEntries } from '../piSessionEntries';
import { readPiWindow } from './bridgedSessionManager';
import { type PiExtensionHostState } from './hostState';

export function createHostEvents(host: PiExtensionHostState) {
  const { models, runtime, turnEntryIds, toolArguments, report, resetBackfill } = host;

  const piCompactionEntry = async (entryId: string): Promise<CompactionEntry | undefined> => {
    const cached = host.sessionManager?.getEntry(entryId);
    if (cached !== undefined) return cached.type === 'compaction' ? cached : undefined;
    const seq = Number(entryId);
    if (Number.isFinite(seq) && typeof runtime.scanEntries === 'function') {
      const page = await runtime.scanEntries(
        { minEntryId: seq as never, maxEntryId: seq as never },
        1,
        undefined,
        BACKGROUND_CONTEXT,
      );
      const item = page.items[0];
      if (item !== undefined) {
        const converted = toPiSessionEntries([item as never]).find((entry) => entry.id === entryId);
        if (converted !== undefined) return converted.type === 'compaction' ? converted : undefined;
      }
    }
    const { entries } = await runtime.readEntriesFrom(seq);
    const converted = toPiSessionEntries(entries).find((entry) => entry.id === entryId);
    return converted?.type === 'compaction' ? converted : undefined;
  };

  const turnBoundaryContext = (): BoundaryContextPreview => {
    const projection = host.sessionManager?.buildSessionProjection();
    const contextEntries = projection?.entries ?? [];
    const contextMessages = projection?.messages ?? [];
    return {
      contextEntries,
      contextMessages,
      llmMessages: contextMessages.filter((message): message is Message => message.role !== 'bashExecution'),
      pendingMessages: [],
      canContinue: contextMessages.at(-1)?.role !== 'assistant',
    };
  };

  /** Harness events, translated into Pi events in AgentSession order. */
  const handleHarnessEvent = async (event: HarnessEvent): Promise<void> => {
    switch (event.type) {
      case 'run_start':
        host.currentOperation = 'run';
        if (host.logicalLoopActive) return;
        host.logicalLoopActive = true;
        host.turnIndex = 0;
        host.runMessages = [];
        turnEntryIds.clear();
        toolArguments.clear();
        await host.runner?.emit({ type: 'agent_start' });
        return;
      case 'run_resume':
        host.currentOperation = 'run';
        return;
      case 'turn_start':
        turnEntryIds.clear();
        await host.runner?.emit({ type: 'turn_start', turnIndex: host.turnIndex, timestamp: Date.now() });
        return;
      case 'message_start':
        await host.runner?.emit({ type: 'message_start', message: event.message });
        return;
      case 'message_update':
        await host.runner?.emit({
          type: 'message_update',
          message: event.message,
          assistantMessageEvent: event.event,
        });
        return;
      case 'message_end':
        if (event.runId !== undefined) host.runMessages.push(event.message);
        if (event.message.role === 'assistant') {
          host.contextTokens = contextTokensOf(event.message.usage, event.message.provider);
          host.servedWindow = servedWindowOf(event.message);
        }
        // Harness persistence has already committed at this boundary, so replacement results cannot
        // be honored faithfully. The handler still observes the same lifecycle boundary.
        await host.runner?.emitMessageEnd({ type: 'message_end', message: event.message });
        return;
      case 'tool_execution_start':
        toolArguments.set(event.toolCallId, event.args);
        await host.runner?.emit({
          type: 'tool_execution_start',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        return;
      case 'tool_execution_update':
        await host.runner?.emit({
          type: 'tool_execution_update',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: toolArguments.get(event.toolCallId),
          partialResult: event.partialResult,
        });
        return;
      case 'tool_execution_end':
        toolArguments.delete(event.toolCallId);
        await host.runner?.emit({
          type: 'tool_execution_end',
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          result: event.result,
          isError: event.isError,
        });
        return;
      case 'entry_appended':
        host.sessionSync?.append(event.entry);
        if (event.entry.type === 'message') turnEntryIds.add(event.entry.id);
        return;
      case 'queue_update':
        host.nativeQueuedMessages = event.queues.filter((item) => item.kind !== 'write').length;
        return;
      case 'turn_end': {
        if (!host.runner?.hasHandlers('turn_end')) {
          turnEntryIds.clear();
          host.turnIndex += 1;
          return;
        }
        // Only commits observed in this turn can satisfy its boundary. Event messages may
        // be cloned or normalized, so resolve persisted IDs rather than object identity.
        const entries = (host.sessionManager?.getBranch() ?? []).filter((entry) =>
          turnEntryIds.has(host.sessionSync?.toHarnessId(entry.id) ?? entry.id),
        );
        turnEntryIds.clear();
        const messageEntryId = entries.findLast(
          (entry) => entry?.type === 'message' && entry.message.role === 'assistant',
        )?.id;
        const toolResultEntryIds = event.toolResults.map(
          (result) =>
            entries.findLast(
              (entry) =>
                entry?.type === 'message' &&
                entry.message.role === 'toolResult' &&
                entry.message.toolCallId === result.toolCallId,
            )?.id,
        );
        if (messageEntryId === undefined || toolResultEntryIds.some((id) => id === undefined)) {
          report('turn_end', new Error('The persisted current-turn entries were not available for the Pi boundary'));
          host.turnIndex += 1;
          return;
        }
        await host.runner?.emitBoundary(
          {
            type: 'turn_end',
            turnIndex: host.turnIndex,
            message: event.message,
            toolResults: event.toolResults,
            messageEntryId,
            toolResultEntryIds: toolResultEntryIds as string[],
            outcome:
              event.message.stopReason === 'aborted'
                ? 'aborted'
                : event.message.stopReason === 'error'
                  ? 'error'
                  : 'completed',
          },
          turnBoundaryContext,
        );
        host.turnIndex += 1;
        return;
      }
      case 'run_end': {
        if (event.successorActive) return;
        // Settlement hooks must see reconciled pending work, not a detached lifecycle snapshot.
        ++host.pendingRead;
        const state = await runtime.readState();
        // Also fence lifecycle reads started while the authoritative read was in flight.
        ++host.pendingRead;
        if (!host.shuttingDown) host.retainedQueuedMessages = Number(state.pendingMessageCount) || 0;
        host.currentOperation = null;
        if (host.logicalLoopActive) {
          host.logicalLoopActive = false;
          await host.runner?.emit({ type: 'agent_end', messages: host.runMessages });
          await host.runner?.emit({ type: 'agent_settled', aborted: event.aborted === true });
        }
        host.runMessages = [];
        turnEntryIds.clear();
        toolArguments.clear();
        return;
      }
      case 'compaction_start':
        host.currentOperation = 'compaction';
        return;
      case 'compaction_end': {
        host.currentOperation = null;
        const fromExtension = host.compactionFromExtension;
        host.compactionFromExtension = false;
        if (event.status !== 'completed') {
          await host.runner?.emit({
            type: 'session_compact_failed',
            reason: event.reason,
            ...(event.status === 'failed' ? { errorMessage: event.error?.message } : {}),
            aborted: event.status === 'aborted',
            willRetry: event.reason === 'overflow',
            fromExtension,
          });
          return;
        }
        // Usage measured against the pre-compaction context no longer describes this one.
        host.contextTokens = null;
        host.servedWindow = null;
        if (!host.runner?.hasHandlers('session_compact')) return;
        if (
          event.entryId !== undefined &&
          event.entryId !== host.windowedCompaction &&
          host.sessionManager !== undefined
        ) {
          const lane = runtime.conversationId;
          const epoch = host.backfillEpoch;
          const before = new Set(host.sessionManager.getEntries().map((entry) => entry.id));
          const pending = host.sessionSync?.pending() ?? [];
          const window = await readPiWindow(runtime);
          if (epoch !== host.backfillEpoch || runtime.conversationId !== lane) return;
          host.sessionSync?.replace(window.entries, [
            ...pending,
            ...host.sessionManager.getEntries().filter((entry) => !before.has(entry.id)),
          ]);
          host.windowedCompaction = window.entries.findLast((entry) => entry.type === 'compaction')?.id;
        }
        const compactionEntry = event.entryId === undefined ? undefined : await piCompactionEntry(event.entryId);
        if (compactionEntry === undefined) return;
        await host.runner?.emit({
          type: 'session_compact',
          compactionEntry,
          fromExtension,
          reason: event.reason,
          // Overflow is the only reason the harness compacts to retry a turn it had to abort.
          willRetry: event.reason === 'overflow',
        });
        return;
      }
      case 'navigation_start':
        resetBackfill();
        turnEntryIds.clear();
        host.currentOperation = 'navigation';
        return;
      case 'navigation_end': {
        resetBackfill();
        host.currentOperation = null;
        if (event.status !== 'completed') return;
        // Even a retained pre-compaction leaf can need older context when it becomes the tip.
        // Rewindow before session_tree so its synchronous context getters see the new branch.
        if (host.sessionManager !== undefined) {
          const lane = runtime.conversationId;
          const epoch = host.backfillEpoch;
          const before = new Set(host.sessionManager.getEntries().map((entry) => entry.id));
          const pending = host.sessionSync?.pending() ?? [];
          const window = await readPiWindow(runtime);
          if (epoch !== host.backfillEpoch || runtime.conversationId !== lane) return;
          host.sessionSync?.replace(window.entries, [
            ...pending,
            ...host.sessionManager.getEntries().filter((entry) => !before.has(entry.id)),
          ]);
          host.contextTokens = window.contextTokens;
          host.servedWindow = window.servedWindow ?? null;
          host.windowedCompaction = window.entries.findLast((entry) => entry.type === 'compaction')?.id;
        }
        const newLeafId = host.sessionSync?.toPiId(event.tipId) ?? event.tipId;
        const oldLeafId = host.sessionSync?.toPiId(event.fromTipId) ?? event.fromTipId;
        if (newLeafId === null) host.sessionManager?.resetLeaf();
        else if (host.sessionManager?.getEntry(newLeafId) !== undefined) host.sessionManager.branch(newLeafId);
        const leaf = newLeafId === null ? undefined : host.sessionManager?.getEntry(newLeafId);
        await host.runner?.emit({
          type: 'session_tree',
          newLeafId,
          oldLeafId,
          ...(leaf?.type === 'branch_summary' ? { summaryEntry: leaf } : {}),
        });
        return;
      }
      case 'value_update':
        if (event.value === 'session_name') {
          await host.runner?.emit({ type: 'session_info_changed', name: event.name });
        }
        return;
      case 'config_update':
        if (event.property === 'model') {
          host.servedWindow = null;
          const model = models.getModel(event.value.provider, event.value.modelId);
          const previous = event.previous as { provider?: unknown; modelId?: unknown } | undefined;
          const previousModel =
            typeof previous?.provider === 'string' && typeof previous.modelId === 'string'
              ? models.getModel(previous.provider, previous.modelId)
              : undefined;
          if (model !== undefined)
            await host.runner?.emit({ type: 'model_select', model, previousModel, source: 'set' });
        } else if (event.property === 'thinkingLevel') {
          await host.runner?.emit({
            type: 'thinking_level_select',
            level: event.value,
            previousLevel: event.previous,
          });
        }
        return;
      default:
        return;
    }
  };

  // An extension that throws must not fault the lane, so the rejection is reported here and
  // the harness sees a settled listener.
  const onHarnessEvent = (event: HarnessEvent): Promise<void> =>
    handleHarnessEvent(event).catch((error: unknown) => report(`event '${event.type}'`, error));

  return { piCompactionEntry, turnBoundaryContext, handleHarnessEvent, onHarnessEvent };
}
