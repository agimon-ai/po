import type { EntryMetadata } from '@agimon-ai/po-agent';
import { UsageDoc, LiveDoc, InboxDoc, type TaskId, type Conversation, type SubmissionDraft } from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';
import { PoProtocolError } from '@agimon-ai/po-contract';
import type { Context } from '@agimon-ai/po-contract/context';
import type { Message } from '@earendil-works/pi-ai';

import { contextUsageOf } from '../services/contextUsage';
import { subagentConversations } from '../services/durableSubagents';
import type {
  DirectHarnessRuntime,
  AgentMessage,
  CheckpointMessageOptions,
  ManualCompactionOutcome,
} from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { checkpointHead, restoreCustomContextWithOrigins } from './contextEntryIndex';
import { authorizeSummary } from './directHarnessRuntimeCompaction';
import { PO_ENTRY_KIND, json, projectDurableConversationEntries } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { cancelStopRelease } from './directHarnessRuntimeStopHold';

export const createAppendEntry =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (entry: SubmissionDraft & { type: 'write' }) => {
    const lane = scope.conversation;
    const submission = await scope.writable(() => lane.submit(entry, scope.context));
    const receipt = await submission.wait(scope.context);
    if (receipt.status !== 'done') throw new Error(`Entry write failed: ${receipt.reason}`);
    return String(receipt.entry);
  };
export { restoreCustomContextWithOrigins };
export const restoreCustomContextMessages = (
  messages: readonly Message[],
  view: Awaited<ReturnType<Conversation['context']>>,
): AgentMessage[] => restoreCustomContextWithOrigins(messages, view).messages;
export const createReadEntries =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    const entries = await projectDurableConversationEntries(scope.conversation, scope.context);
    scope.options.onFullHistoryRead?.(scope.sessionId, entries.length);
    return { entries, leafId: entries.at(-1)?.id ?? null };
  };
export const createGetContextUsage =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    const lane = scope.conversation;
    const state = await scope.projection.snapshots.statistics(lane.id, scope.context);
    const agent = await lane.agent(scope.context);
    const selected = agent.model ? scope.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
    return contextUsageOf(
      state?.contextTokens ?? null,
      selected?.contextWindow,
      (state?.windowEntry ?? 0) > (scope.windowResetThrough ?? -1) ? state?.servedWindow : null,
      selected,
    );
  };
export const createGetSessionStats =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    const lane = scope.conversation;
    const next = await scope.projection.snapshots.statistics(lane.id, scope.context);
    if (!next?.complete)
      throw new Error('Session statistics are unavailable for history without complete write-time snapshots.');
    const agent = await lane.agent(scope.context);
    const selected = agent.model ? scope.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
    const contextUsage = contextUsageOf(
      next.contextTokens,
      selected?.contextWindow,
      (next.windowEntry ?? 0) > (scope.windowResetThrough ?? -1) ? next.servedWindow : null,
      selected,
    );
    const usage = scope.attached
      ? await scope.harness.snapshot(UsageDoc, lane.id, scope.context)
      : await scope.harness.usage(scope.context);
    // A child's spend is its launcher's to report, so the main lane leaves its lanes out.
    const children = scope.attached
      ? []
      : await Promise.all(
          (await subagentConversations(scope.harness, scope.context)).map((id) =>
            scope.harness.snapshot(UsageDoc, id, scope.context),
          ),
        );
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    let cost = 0;
    const add = (ledger: typeof usage, sign: number) => {
      const rows = [...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})];
      for (const u of rows) {
        tokens.input += sign * u.input;
        tokens.output += sign * u.output;
        tokens.cacheRead += sign * u.cacheRead;
        tokens.cacheWrite += sign * u.cacheWrite;
        tokens.total += sign * u.totalTokens;
        cost += sign * u.cost.total;
      }
    };
    add(usage, 1);
    for (const child of children) add(child, -1);
    // Durable in-harness child spend, so the session total survives restarts without po-team's live status.
    let agents = 0;
    for (const child of children)
      for (const u of [...Object.values(child?.models ?? {}), ...Object.values(child?.tools ?? {})])
        agents += u.cost.total;
    return {
      sessionId: scope.sessionId,
      // Keep the source in headless telemetry, not the versioned session stats protocol.
      ...(contextUsage === undefined
        ? {}
        : {
            contextUsage: {
              tokens: contextUsage.tokens,
              contextWindow: contextUsage.contextWindow,
              percent: contextUsage.percent,
            },
          }),
      messageCount: next.messageCount,
      totalMessages: next.messageCount,
      userMessages: next.userMessages,
      assistantMessages: next.assistantMessages,
      toolCalls: next.toolCalls,
      toolResults: next.toolResults,
      tokens,
      cost,
      totalCost: cost,
      ...(scope.attached ? {} : { costBreakdown: { own: cost, agents, total: cost + agents } }),
      usage: {
        input: tokens.input,
        output: tokens.output,
        cacheRead: tokens.cacheRead,
        cacheWrite: tokens.cacheWrite,
        totalTokens: tokens.total,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      },
    };
  };
export const createGetSessionUsage =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (): Promise<import('../schemas/hubChannel').PoHubSessionUsage> => {
    const lane = scope.conversation;
    const next = await scope.projection.snapshots.statistics(lane.id, scope.context);
    // Snapshot this conversation, not harness.usage(), which also includes child lanes.
    const ledger = await scope.harness.snapshot(UsageDoc, lane.id, scope.context);
    const rows = [...Object.values(ledger?.models ?? {}), ...Object.values(ledger?.tools ?? {})];
    const measured = (value: unknown): value is number =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0;
    const tokens = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const completeTokens =
      rows.length > 0 &&
      rows.every((row) => [row.input, row.output, row.cacheRead, row.cacheWrite, row.totalTokens].every(measured));
    if (completeTokens) {
      for (const row of rows) {
        tokens.input += row.input;
        tokens.output += row.output;
        tokens.cacheRead += row.cacheRead;
        tokens.cacheWrite += row.cacheWrite;
        tokens.total += row.totalTokens;
      }
    }
    const completeCost = rows.length > 0 && rows.every((row) => measured(row.cost?.total));
    return {
      ...(next?.complete ? { toolCount: next.distinctToolCalls } : {}),
      ...(completeTokens ? { tokens } : {}),
      ...(completeCost ? { costUsd: rows.reduce((total, row) => total + row.cost.total, 0) } : {}),
    };
  };
export const createDispose =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () =>
    (scope.disposePromise ??= (async () => {
      cancelStopRelease(scope);
      scope.switchBoundary?.resume();
      scope.switchGate?.open();
      for (const pending of scope.toolBoundaryQueue.splice(0)) pending.reject(new Error('Direct harness is disposed'));
      // Waiting external operations see the disposal now instead of at their next poll, even while interrupt runs.
      for (const wake of scope.laneWaiters) wake();
      scope.laneWaiters.clear();
      const failures: unknown[] = [];
      const attempt = async (cleanup: () => Promise<unknown>) => {
        try {
          await cleanup();
          return true;
        } catch (error) {
          failures.push(error);
          return false;
        }
      };
      // A lane detaches without aborting its durable task; no new provider call may use that attachment.
      if (!scope.attached) await attempt(scope.interrupt);
      scope.state.disposed = true;
      scope.receipts.dispose();
      await Promise.all([
        scope.releaseProviderSession && attempt(scope.releaseProviderSession),
        ...(scope.attached
          ? []
          : [...scope.laneProviderSessions.values()].map((lane) => lane && attempt(lane.release))),
      ]);
      scope.executionGrants.clear();
      scope.operationGrants.clear();
      for (const validator of scope.snapshotValidators.values()) validator.dispose();
      scope.snapshotValidators.clear();
      await attempt(async () => scope.watcher?.stop());
      await attempt(() => scope.eventsSettled);
      if (!scope.attached) {
        const harnessClosed = await attempt(() => scope.harness.close(scope.context));
        await attempt(() => scope.environment!.cleanup(scope.context));
        if (harnessClosed) await attempt(() => scope.storage.release(scope.context));
      }
      scope.resolveExited(failures.length ? 1 : 0);
      if (failures.length) throw new AggregateError(failures, 'Direct harness cleanup failed');
    })());
export const createRecordUsage =
  <TContext extends object | undefined>(
    scope: LaneRuntimeScope<TContext>,
  ): DirectHarnessRuntime<TContext>['recordUsage'] =>
  (usage, usageOptions) => {
    const lane = scope.conversation;
    return scope.writable(() =>
      lane.commit(async (tx) => {
        const ledger = await tx.doc(UsageDoc, lane.id);
        const key = 'po/auxiliary';
        const previous = ledger.models[key];
        ledger.models[key] = previous
          ? {
              ...usage,
              input: previous.input + usage.input,
              output: previous.output + usage.output,
              cacheRead: previous.cacheRead + usage.cacheRead,
              cacheWrite: previous.cacheWrite + usage.cacheWrite,
              totalTokens: previous.totalTokens + usage.totalTokens,
              cost: {
                input: previous.cost.input + usage.cost.input,
                output: previous.cost.output + usage.cost.output,
                cacheRead: previous.cost.cacheRead + usage.cost.cacheRead,
                cacheWrite: previous.cost.cacheWrite + usage.cost.cacheWrite,
                total: previous.cost.total + usage.cost.total,
              },
            }
          : usage;
        const entry = await tx.appendEntry(lane.id, { kind: 'po.usage', data: json({ usage, ...usageOptions }) });
        return String(entry.id);
      }, scope.context),
    );
  };
export const createCommitCheckpointMessage =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async (
    registration: { active: boolean },
    lane: Conversation,
    message: AgentMessage,
    ctx: Context,
    scopeIsOpen: () => boolean = () => true,
    taskId?: TaskId,
    messageOptions?: CheckpointMessageOptions,
  ): Promise<string | undefined> => {
    const reset = messageOptions?.resetContext;
    const usable = () =>
      registration.active &&
      !scope.switchGate &&
      scopeIsOpen() &&
      !scope.state.disposed &&
      !scope.state.quarantined &&
      !scope.external &&
      scope.conversation.id === lane.id &&
      !ctx.abortSignal?.aborted;
    if (!usable()) return;
    return scope.writable(async () => {
      if (!usable()) return;
      return scope.harness.commit(async (tx) => {
        if (!usable()) return;
        const live = await tx.doc(LiveDoc, lane.id);
        const inbox = await tx.doc(InboxDoc, lane.id);
        if (
          !usable() ||
          live.compactions?.length ||
          inbox.items.some((item) => item.mode !== 'write') ||
          (taskId === undefined ? live.run !== undefined : live.run?.taskId !== taskId)
        )
          return;
        const entry = await tx.appendEntry(lane.id, {
          kind: PO_ENTRY_KIND,
          data: json({
            type: 'message',
            message,
            timestamp: message.timestamp,
            ...(reset?.compactionTokensBefore === undefined
              ? {}
              : { compactionTokensBefore: reset.compactionTokensBefore }),
          }),
          model: convertToLlm(
            reset ? [checkpointHead(message, reset.compactionTokensBefore), ...reset.retainedMessages] : [message],
          ),
          ...(reset ? { head: 'self' as const } : {}),
          ...(messageOptions?.metadata === undefined ? {} : { metadata: messageOptions.metadata }),
        });
        return String(entry.id);
      }, ctx);
    });
  };
export const createAppendMessage =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (message: AgentMessage, requestId?: string, metadata?: EntryMetadata) =>
    scope.appendEntry({
      type: 'write',
      ...(requestId === undefined ? {} : { requestId }),
      entry: {
        kind: PO_ENTRY_KIND,
        data: json({ type: 'message', message, timestamp: message.timestamp }),
        model: convertToLlm([message]),
        ...(metadata === undefined ? {} : { metadata }),
      },
    });
export const createAppendMessageOnce =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  (message: AgentMessage, requestId: string, metadata?: EntryMetadata) => {
    const lane = scope.conversation;
    return scope.writable(() =>
      scope.harness.commit(async (tx) => {
        const accepted = await tx.submissionByRequest(lane.id, requestId);
        if (accepted?.entry !== undefined) return String(accepted.entry);
        if (accepted?.status === 'unanswered' && (accepted.reason === 'revoked' || accepted.reason === 'target_ended'))
          throw new Error('Message delivery was refused.');
        // A stopped follow-up may have placed its message through internal delivery's passive fallback.
        const key = accepted?.type === 'input' && accepted.status === 'unanswered' ? `${requestId}:context` : requestId;
        const previous = key === requestId ? accepted : await tx.submissionByRequest(lane.id, key);
        if (previous?.entry !== undefined) return String(previous.entry);
        if (previous) throw new Error('Message delivery has not been placed.');
        const live = await tx.doc(LiveDoc, lane.id);
        const inbox = await tx.doc(InboxDoc, lane.id);
        if (
          scope.state.disposed ||
          scope.conversation !== lane ||
          live.run ||
          live.compactions?.length ||
          inbox.items.length
        )
          throw new Error('The session is busy. Message not appended.');
        // Commit the passive entry and its deduplication receipt together. Never drain the input queue.
        const entry = await tx.appendEntry(lane.id, {
          kind: PO_ENTRY_KIND,
          data: json({ type: 'message', message, timestamp: message.timestamp }),
          model: convertToLlm([message]),
          ...(metadata === undefined ? {} : { metadata }),
        });
        await tx.createSubmission({
          conversationId: lane.id,
          type: 'write',
          requestId: key,
          status: 'done',
          entry: entry.id,
        });
        return String(entry.id);
      }, scope.context),
    );
  };
export const createMainOnly =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  () => {
    if (scope.attached) throw new Error('Session state belongs to the main lane.');
  };
export const createStartManualCompaction =
  <TContext extends object | undefined>(
    scope: LaneRuntimeScope<TContext>,
  ): LaneRuntimeScope<TContext>['startManualCompaction'] =>
  async (instructions, clear, options) => {
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    // The Harness reads the main lane's settings, so only the main lane can swap in a keep-nothing compaction.
    if (scope.attached) throw new Error('Manual compaction runs on the main lane only.');
    scope.guardUserAdmission();
    const busy = 'An operation is already running. Wait for it to finish, then try again.';
    const switching = !clear && instructions?.startsWith('[po-settings-switch]');
    if (scope.switchGate?.owner && !switching) throw new PoProtocolError({ code: 'busy', message: busy });
    if (scope.external || scope.compactionAdmission || scope.handingOff.size > 0)
      throw new PoProtocolError({ code: 'busy', message: busy });
    scope.compactionAdmission = true;
    let handedOff = false;
    const previous = scope.settings;
    const summaryAttempt = switching ? authorizeSummary(scope, options) : undefined;
    const releaseAdmission = async () => {
      scope.settings = previous;
      delete scope.manualCompaction.conversationId;
      delete scope.manualCompaction.clear;
      delete scope.switchTask;
      scope.compactionAdmission = false;
      try {
        if (!(await scope.nativeExecution())) await scope.flushToolBoundary();
      } finally {
        void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
      }
    };
    try {
      const generation = switching ? scope.switchBoundary?.generation : undefined;
      if (!generation && (await scope.execution())) throw new PoProtocolError({ code: 'busy', message: busy });
      if (
        !clear &&
        !switching &&
        options.allowNoopShortCircuit &&
        !scope.hasSubstantiveManualCompactionContent(await scope.conversation.context(scope.context))
      ) {
        return { status: 'noop', reason: 'nothing_to_compact' };
      }
      // Only ordinary manual tasks need the harness-wide keep-nothing override. Switches select their own cut.
      if (!switching)
        scope.settings = { ...scope.settings, compaction: { ...scope.settings.compaction, keepRecentTokens: 0 } };
      scope.manualCompaction.conversationId = String(scope.conversation.id);
      if (clear) scope.manualCompaction.clear = true;
      // A normal write queues behind the generation waiting for this checkpoint.
      const task = await scope.writable(async () => {
        if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
        return scope.conversation.compact(instructions, scope.context, generation, summaryAttempt);
      });
      if (switching) scope.switchTask = String(task);
      const settledWithRaw = (async (): Promise<{ outcome: ManualCompactionOutcome; rawOutcome?: unknown }> => {
        try {
          const receipt = await scope.harness.waitForTask(task, scope.context);
          await scope.eventsSettled;
          const rawOutcome = receipt.state.outcome;
          if (rawOutcome.status === 'failed' || rawOutcome.status === 'faulted' || rawOutcome.status === 'orphaned') {
            const reason = rawOutcome.status === 'orphaned' ? rawOutcome.reason : rawOutcome.error.message;
            return {
              outcome: { status: 'failed', error: reason.trim() || rawOutcome.status },
              rawOutcome,
            };
          }
          if (rawOutcome.status === 'aborted') {
            return { outcome: { status: 'cancelled' }, rawOutcome };
          }
          const result = rawOutcome.status === 'completed' ? rawOutcome.result : undefined;
          const summary = result?.submissionId
            ? await scope.harness.submission(result.submissionId, scope.context)
            : undefined;
          const status = await summary?.status(scope.context);
          if (status?.status === 'queued') {
            return {
              outcome: { status: 'failed', error: 'Manual compaction write remained queued unexpectedly.' },
              rawOutcome,
            };
          }
          const entryId = result?.entryId ?? (status && 'entry' in status ? status.entry : undefined);
          if (entryId !== undefined) {
            return { outcome: { status: 'completed', entryId: String(entryId) }, rawOutcome };
          }
          if (switching && !result?.noSafePrefix) throw new Error('Settings switch checkpoint was not committed.');
          return { outcome: { status: 'nothing_to_compact' }, rawOutcome };
        } catch (error) {
          return {
            outcome: { status: 'failed', error: error instanceof Error ? error.message : String(error) },
            rawOutcome: error,
          };
        } finally {
          try {
            await releaseAdmission();
          } catch (error) {
            scope.emit({ type: 'error', code: 'compaction', error: String(error) });
          }
        }
      })();
      handedOff = true;
      return { status: 'accepted', taskId: String(task), settledWithRaw };
    } finally {
      if (!handedOff) await releaseAdmission();
    }
  };
