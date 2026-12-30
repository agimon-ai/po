import {
  type AgentEvent,
  type CompactionResult,
  LiveDoc,
  openConversationTransport,
  type SubmissionId,
  type TaskId,
} from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import type { Context } from '@agimon-ai/po-contract/context';
import type { ToolResultMessage } from '@earendil-works/pi-ai';
import { Deferred, Exit, SubscriptionRef } from 'effect';

import { AGENT_SETTLED_ENTRY_TYPE, SETTLEMENT_PREFIX } from '../constants/agentSettled';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import type { HarnessEvent } from '../types/server/directHarnessRuntime';
import { settledInputs } from './directHarnessRuntimeAuthority';
import { freezeSnapshot, json } from './directHarnessRuntimeHelpers';
import type { LaneRuntimeScope, ObservedCompactionMeta } from './directHarnessRuntimeScope';

type CompactionEnd = Extract<HarnessEvent, { type: 'compaction_end' }>;
type PendingCompaction = ReturnType<typeof pendingCompaction>;
function pendingCompaction(event: Extract<AgentEvent, { type: 'compaction_end' }>, observed?: ObservedCompactionMeta) {
  return {
    type: 'compaction_end' as const,
    reason: event.reason,
    taskId: String(event.taskId),
    error: event.error === undefined ? undefined : new Error(event.error),
    ...(observed
      ? {
          fromHook: observed.fromHook,
          summarySource: observed.source,
          ...(observed.model === undefined ? {} : { summaryModel: observed.model }),
          ...(observed.tokensBefore === undefined ? {} : { tokensBefore: observed.tokensBefore }),
          ...(observed.details === undefined ? {} : { details: observed.details }),
        }
      : {}),
  };
}

export const createAttach =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async () => {
    if (scope.watcher) await scope.watcher.stop();
    const transport = await openConversationTransport(scope.harness, scope.conversation.id, scope.context);
    // Start at the transport's predecessor, not a later snapshot that may already include the next commit.
    scope.currentRun = () => SubscriptionRef.getUnsafe(transport.live)?.run;
    scope.activeRunId = scope.currentRun()?.runId;
    const inbox = SubscriptionRef.getUnsafe(transport.inbox);
    let trackedInbox = new Set((inbox?.items ?? []).map((item) => item.id));
    const pendingCompactions = new Map<SubmissionId, PendingCompaction>();
    let stopped = false;
    const reportLifecycleError = (error: unknown) =>
      scope.emit({ type: 'error', code: 'lifecycle_update', error: String(error) });
    // Subscribed now, delivered once the listener starts: nothing published in between is lost. Once started, a
    // batch goes straight to the listener, with no extra hop, so run_end settles before prompt waiters resume.
    type Delivery = [(events: AgentEvent[], context: Context) => Promise<void>, (error: unknown) => void];
    let delivery: Delivery | undefined;
    const startedDeferred = Deferred.makeUnsafe<Delivery>();
    const start = (next: Delivery) => {
      delivery = next;
      Deferred.doneUnsafe(startedDeferred, Exit.succeed(next));
    };
    const started = runPoBoundaryPromise(Deferred.await(startedDeferred));
    const controlLimits = {
      queueBudget: scope.queueBudget,
      maxQueueDepth: scope.maxExtensionQueueDepth,
      maxQueueBytes: scope.maxExtensionQueueBytes,
    };
    transport.subscribeControl(
      async (batch) => {
        const [listener] = delivery ?? (await started);
        await listener([...batch.events], batch.context);
      },
      (error) => void started.then(([, report]) => report(error)),
      {
        ...controlLimits,
        onQueueOverload: ({ depth, estimatedBytes }) =>
          scope.handleQueueOverload('conversation_events', depth, estimatedBytes),
      },
    );
    scope.watcher = {
      predecessorId: transport.predecessorId,
      start: (listener, report) => start([listener, report]),
      stop: () => {
        stopped = true;
        pendingCompactions.clear();
        return transport.close();
      },
    };
    let predecessor = scope.watcher.predecessorId;
    // pi-durable streams tool output as trim/append deltas of a retained window; clients expect the whole window.
    const toolOutputs = new Map<string, string>();
    let frozenPartialBlocks: unknown[] = [];
    scope.lastAssistant = undefined;
    scope.partial = undefined;
    scope.toolResults = [];
    const emitCompactionEnd = async (mapped: CompactionEnd, eventContext: Context) => {
      if (stopped) return;
      scope.emit(mapped);
      const drain = scope.enqueueDelivery(mapped, eventContext);
      if (drain) await drain;
      scope.eventsSettled = scope.eventsSettled.finally(async () => {
        try {
          await scope.clearSettledAbort();
        } catch (error) {
          scope.emit({ type: 'error', code: 'lifecycle_update', error: String(error) });
        }
        // waitForTask already removed the finished task. Manual compaction wakes again after cleanup.
        void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
      });
    };
    scope.watcher.start(
      async (events, eventContext) => {
        if (stopped) return;
        // pi-durable emits a placed steer's message_end before the inbox_update that drops it, so read ahead.
        const placedByEntryId = new Map<string, string>();
        const starting = events.find((event) => event.type === 'run_start');
        const deferredByEntryId = new Map<string, CompactionEnd>();
        const deferredWithoutEntry: CompactionEnd[] = [];
        const flushDeferred = async () => {
          for (const end of deferredByEntryId.values()) await emitCompactionEnd(end, eventContext);
          deferredByEntryId.clear();
          for (const end of deferredWithoutEntry) await emitCompactionEnd(end, eventContext);
          deferredWithoutEntry.length = 0;
        };
        for (const event of events) {
          if (event.type !== 'inbox_update') continue;
          const current = new Set(event.items.map((item) => item.id));
          for (const id of trackedInbox) {
            if (current.has(id)) continue;
            const record = await scope.storage.storage.submission(id, eventContext);
            if (record?.type === 'input' && record.entry !== undefined)
              placedByEntryId.set(String(record.entry), String(id));
            const pending = pendingCompactions.get(id);
            if (!pending) continue;
            pendingCompactions.delete(id);
            if (record?.status === 'done' && record.entry !== undefined) {
              const entryId = String(record.entry);
              deferredByEntryId.set(entryId, { ...pending, status: 'completed', entryId });
            } else if (record?.status === 'unanswered') {
              deferredWithoutEntry.push({ ...pending, status: 'aborted' });
            } else {
              deferredWithoutEntry.push({
                ...pending,
                status: 'failed',
                error: new Error(
                  `Compaction submission ${id} left the inbox without an entry (${record?.status ?? 'missing'}).`,
                ),
              });
            }
          }
          trackedInbox = current;
        }
        for (const event of events) {
          if (event.type === 'turn_end' || event.type === 'run_end' || event.type === 'inbox_update') {
            if (deferredByEntryId.size || deferredWithoutEntry.length) await flushDeferred();
          }
          scope.admissionRevision++;
          let mapped: HarnessEvent | undefined;
          if (event.type === 'turn_start' || event.type === 'run_start') {
            scope.lastAssistant = undefined;
            scope.partial = undefined;
            frozenPartialBlocks = [];
            scope.toolResults = [];
          }
          let turnId: string | undefined;
          if (event.type === 'message_end' || event.type === 'entry_appended') {
            const entries = projectDurableEntries([event.entry]);
            const submissionId = placedByEntryId.get(String(event.entry.id));
            // At FINAL the old task appends the new run's input. Receipt membership beats producer identity.
            turnId = event.turnId;
            if (submissionId !== undefined) {
              if (starting?.type === 'run_start' && starting.inputs.some((id) => String(id) === submissionId))
                turnId = starting.runId;
              else turnId ??= scope.activeRunId;
            }
            for (const entry of entries) {
              entry.parentId = predecessor === undefined ? null : String(predecessor);
              const verified = {
                ...entry,
                ...(turnId === undefined ? {} : { turnId }),
                ...(submissionId === undefined ? {} : { submissionId }),
              };
              if (turnId !== undefined) {
                let members = scope.runEntryIds.get(turnId);
                if (!members) scope.runEntryIds.set(turnId, (members = new Set()));
                members.add(entry.id);
              }
              const added: HarnessEvent = { type: 'entry_appended', entry: verified };
              scope.emit({ type: 'entry_appended', entry: verified });
              const drain = scope.enqueueDelivery(added, eventContext);
              if (drain) await drain;
            }
            predecessor = event.entry.id;
          }
          if (event.type === 'run_start') scope.activeRunId = event.runId;
          if (event.type === 'turn_start' || event.type === 'compaction_start') mapped = { type: event.type };
          if (event.type === 'run_start') mapped = { type: 'run_start', runId: scope.activeRunId };
          if (event.type === 'message_start') {
            if (event.message.role === 'assistant') scope.partial = structuredClone(event.message);
            // pi-durable starts a saved message just before the message_end that carries its entry.
            const end = events.find((next) => next.type === 'message_end' && next.entry.model?.[0] === event.message);
            mapped = {
              type: 'message_start',
              message: event.message,
              ...(end?.type === 'message_end' ? { entryId: String(end.entry.id) } : {}),
            };
          }
          if (event.type === 'message_end' && event.entry.model?.[0]) {
            const projected = projectDurableEntries([event.entry])[0];
            const message =
              projected?.type === 'message' && projected.message.role === 'custom'
                ? projected.message
                : event.entry.model[0];
            if (message.role === 'assistant') scope.lastAssistant = message;
            if (message.role === 'toolResult') scope.toolResults.push(message);
            mapped = {
              type: 'message_end',
              message,
              entryId: String(event.entry.id),
              ...(turnId === undefined ? {} : { runId: turnId }),
            };
          }

          // The runId lets a hook tie a tool call to its run, as Voice does to skip its idle narration after narrate.
          if (event.type === 'tool_execution_start')
            mapped = {
              ...event,
              type: 'tool_execution_start',
              args: scope.hookedArgs.get(event.toolCallId) ?? event.args,
              ...(scope.activeRunId === undefined ? {} : { runId: scope.activeRunId }),
            };
          if (event.type === 'tool_execution_end') {
            toolOutputs.delete(event.toolCallId);
            scope.hookedArgs.delete(event.toolCallId);
            const position = event.entry?.model?.findIndex((m) => m.role === 'toolResult') ?? -1;
            const result = position < 0 ? undefined : (event.entry!.model![position] as ToolResultMessage);
            mapped = {
              type: 'tool_execution_end',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              result: {
                content: result?.content ?? [],
                details: result?.details === undefined ? undefined : json(result.details),
              },
              isError: result?.isError ?? true,
              // The saved entry, numbered as projectDurableEntries numbers it, so clients can read its images back.
              ...(position < 0
                ? {}
                : { entryId: position ? `${event.entry!.id}:${position}` : String(event.entry!.id) }),
            };
          }
          if (event.type === 'turn_end' && scope.lastAssistant) {
            mapped = {
              type: 'turn_end',
              message: scope.lastAssistant,
              toolResults: scope.toolResults,
              runId: scope.activeRunId,
            };
            scope.toolResults = [];
            toolOutputs.clear();
            scope.lastAssistant = undefined;
            scope.partial = undefined;
            frozenPartialBlocks = [];
          }
          if (event.type === 'message_update' && scope.partial) {
            for (const change of event.changes) {
              if (change.type === 'message') {
                scope.partial = structuredClone(change.message);
                frozenPartialBlocks = [];
              } else if ('block' in change) {
                scope.partial.content[change.contentIndex] = structuredClone(change.block);
                frozenPartialBlocks[change.contentIndex] = undefined;
              }
              const block = 'contentIndex' in change ? scope.partial.content[change.contentIndex] : undefined;
              if (change.type === 'text_delta' && block?.type === 'text') {
                block.text += change.delta;
                frozenPartialBlocks[change.contentIndex] = undefined;
              }
              if (change.type === 'thinking_delta' && block?.type === 'thinking') {
                block.thinking += change.delta;
                frozenPartialBlocks[change.contentIndex] = undefined;
              }
              {
                // Structurally share unchanged frozen sibling blocks to avoid O(N^2) deep cloning per delta.
                const size = { bytes: 0 };
                const content = scope.partial.content.map((item, idx) => {
                  const cached = frozenPartialBlocks[idx];
                  if (cached !== undefined) return cached as typeof item;
                  const frozen = freezeSnapshot(structuredClone(item), size);
                  frozenPartialBlocks[idx] = frozen;
                  return frozen;
                });
                Object.freeze(content);
                const snapshot = Object.freeze({ ...scope.partial, content });
                const update: HarnessEvent = {
                  type: 'message_update',
                  message: snapshot,
                  event:
                    'delta' in change
                      ? {
                          type: change.type,
                          contentIndex: change.contentIndex,
                          delta: change.delta,
                          partial: snapshot,
                        }
                      : { type: 'start', partial: snapshot },
                };
                // Clients read the streaming message from session `live`; extensions get the delta below.
                scope.emit({ type: 'message_update', message: update.message });
                const drain = scope.enqueueDelivery(update, eventContext, size.bytes + 128);
                if (drain) await drain;
              }
            }
          }
          if (event.type === 'tool_execution_update') {
            const previous = toolOutputs.get(event.toolCallId) ?? '';
            const output = !event.output
              ? previous
              : 'set' in event.output
                ? event.output.set
                : previous.slice(event.output.trimStart ?? 0) + (event.output.append ?? '');
            toolOutputs.set(event.toolCallId, output);
            mapped = {
              type: 'tool_execution_update',
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              partialResult: { content: [{ type: 'text', text: output }], details: event.details },
            };
          }
          if (event.type === 'compaction_end') {
            const taskId = String(event.taskId);
            const receipt = await scope.harness.waitForTask(event.taskId as TaskId<CompactionResult>, eventContext);
            const outcome = receipt.state.outcome;
            const result = outcome.status === 'completed' ? outcome.result : undefined;
            const observed = scope.compactionMetaByTaskId.get(taskId);
            scope.compactionMetaByTaskId.delete(taskId);
            const pending = pendingCompaction(event, observed);
            // The durable record may already be done. Only the inbox at this commit tells us to defer.
            if (result?.submissionId !== undefined && trackedInbox.has(result.submissionId)) {
              if (!stopped) pendingCompactions.set(result.submissionId, pending);
              continue;
            }
            const summary = result?.submissionId
              ? await scope.harness.submission(result.submissionId, eventContext)
              : undefined;
            const status = await summary?.status(eventContext);
            const entryId = result?.entryId ?? (status && 'entry' in status ? status.entry : undefined);
            await emitCompactionEnd(
              {
                ...pending,
                status:
                  outcome.status === 'completed'
                    ? entryId !== undefined
                      ? 'completed'
                      : 'aborted'
                    : outcome.status === 'aborted'
                      ? 'aborted'
                      : 'failed',
                entryId: entryId === undefined ? undefined : String(entryId),
              },
              eventContext,
            );
            continue;
          }
          if (event.type === 'inbox_update') {
            mapped = { type: 'queue_update', queues: event.items.map((item) => ({ kind: item.mode })) };
            // Pending steers live in the lifecycle, so an inbox change republishes it.
            void scope.publish().catch(reportLifecycleError);
          }
          if (event.type === 'message_end') {
            for (const message of event.entry.model ?? [])
              if (message.role === 'assistant') {
                const drain = scope.enqueueDelivery(
                  { type: 'usage', row: { id: String(event.entry.id), usage: message.usage } },
                  eventContext,
                );
                if (drain) await drain;
              }
          }
          if (event.type === 'run_end') {
            const runId = event.runId ?? 'legacy-settlement:' + crypto.randomUUID();
            // Detach this run's verified members before a successor can publish its own entries.
            const members = scope.runEntryIds.get(runId) ?? new Set<string>();
            scope.runEntryIds.delete(runId);
            const settledEvent = { runId, timestamp: Date.now(), entryIds: [] as string[] };
            // Listener cleanup is serial. Only the newest episode may clear the busy fence.
            const settlement = SETTLEMENT_PREFIX + crypto.randomUUID();
            scope.settling = settlement;
            // A finished run stops accepting steers immediately, even if its ordered listeners take minutes.
            void scope.publish().catch(reportLifecycleError);
            const release = () => {
              if (scope.settling === settlement) scope.settling = undefined;
            };
            scope.eventsSettled = scope.eventsSettled
              .then(async () => {
                if (!(await scope.nativeExecution()) && !scope.external) await scope.flushToolBoundary();
                await scope.reconcile();
                const { statuses, personRequestId: request } = await settledInputs(
                  scope,
                  event.inputs,
                  members,
                  eventContext,
                );
                const personRequestId = event.runId ? request : undefined;
                settledEvent.entryIds = [...members];
                try {
                  await scope.writable(() =>
                    scope.harness.commit(
                      (tx) =>
                        tx.appendEntry(scope.conversation.id, { kind: AGENT_SETTLED_ENTRY_TYPE, data: settledEvent }),
                      eventContext,
                    ),
                  );
                } catch (error) {
                  scope.emit({ type: 'error', code: 'agent_settled', error: String(error) });
                }
                const live = await scope.harness.snapshot(LiveDoc, scope.conversation.id, eventContext);
                const successorActive = !!live?.run && live.run.runId !== settledEvent.runId;
                // Read terminal input outcomes, including cancellation before any assistant message.
                const aborted = statuses.some(
                  (status) => status.status === 'unanswered' && status.reason === 'aborted',
                );
                mapped = { type: 'run_end', runId: settledEvent.runId, successorActive, aborted };
                scope.emit(mapped);
                const cohort = scope.attached ? undefined : { runId, writes: [] as Promise<SubmissionId>[] };
                scope.settleCohort = cohort;
                try {
                  // Only the internal hook gets request identity, never the presentation frame.
                  await scope.deliver(
                    personRequestId && !successorActive ? { ...mapped, personRequestId } : mapped,
                    eventContext,
                  );
                } finally {
                  scope.settleCohort = undefined;
                }
                if (cohort) {
                  // Detached calls started within the window still get to finish their durable admission.
                  await Promise.allSettled(cohort.writes);
                  try {
                    await scope.promoteCohort();
                  } catch (error) {
                    scope.emit({ type: 'error', code: 'settle_batch', error: String(error) });
                  }
                }
                release();
                const lifecycle = await scope.publish();
                if (!lifecycle.operation) {
                  scope.logicalLoopActive = false;
                  scope.emit({ type: 'agent_end', runId: settledEvent.runId });
                  scope.emit({ type: 'agent_settled', ...settledEvent });
                }
              })
              .catch((error) => scope.emit({ type: 'error', code: 'settled_event', error: String(error) }))
              .finally(async () => {
                release();
                for (const id of event.inputs) {
                  scope.deliveredInputs.add(id);
                  scope.internalDelivery.get(id)?.resolve();
                }
                while (scope.deliveredInputs.size > 128)
                  scope.deliveredInputs.delete(scope.deliveredInputs.values().next().value!);
                try {
                  await scope.clearSettledAbort();
                  await scope.publish();
                } catch (error) {
                  reportLifecycleError(error);
                }
                // Do not await dispatch here: it waits for this settlement chain.
                void scope
                  .dispatch()
                  .catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
              });
          } else if (mapped) {
            // Protocol publication must not wait for extension hooks on earlier events.
            scope.emit(mapped);
            if (mapped.type === 'run_start') {
              if (!scope.logicalLoopActive) scope.emit({ type: 'agent_start' });
              scope.logicalLoopActive = true;
              void scope.publish().catch(reportLifecycleError);
            }
            const drain = scope.enqueueDelivery(mapped, eventContext);
            if (drain) await drain;
          }
          if (event.type === 'entry_appended' || event.type === 'message_end') {
            const entryId = String(event.entry.id);
            const end = deferredByEntryId.get(entryId);
            if (end) {
              deferredByEntryId.delete(entryId);
              await emitCompactionEnd(end, eventContext);
            }
          }
        }
        if (deferredByEntryId.size || deferredWithoutEntry.length) await flushDeferred();
      },
      (error) => scope.emit({ type: 'error', code: 'conversation_events', error: String(error) }),
    );
  };
