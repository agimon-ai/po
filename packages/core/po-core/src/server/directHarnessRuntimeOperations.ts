import {
  checkEntryMetadataFilter,
  type ConversationId,
  type EntryId,
  type EntryMetadata,
  normalizeEntryMetadata,
} from '@agimon-ai/po-agent';
import { convertToLlm } from '@agimon-ai/po-agent/sessionFormat';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';
import { awaitWithContext, withAbortSignal } from '@agimon-ai/po-contract/context';
import { IdentityHistoryDoc, LabelsDoc } from '@agimon-ai/po-persist';
import type { Message, AssistantMessage } from '@earendil-works/pi-ai';
import { Effect } from 'effect';

import { PoHeadlessToolBusyError } from '../dataTypes/headlessErrors';
import { runPoBoundaryPromise } from '../schemas/effectBoundary';
import { PO_PROFILE_IDENTITY_ENTRY_TYPE } from '../schemas/profileIdentity';
import { navigateDurableConversation } from '../services/durableNavigation';
import { FormerMainBranchDoc } from '../services/durableNavigation/docs';
import type { DirectHarnessRuntime, HarnessEvent } from '../types/server/directHarnessRuntime';
import { requireAssistant as assertAssistantOn } from './agentSessionAccess';
import { PO_ENTRY_KIND, asHarnessError, customEntryJson, json, nativeId, text } from './directHarnessRuntimeHelpers';
import {
  findLatestCompactionBoundary,
  readBranchEdits,
  readEntriesById,
  scanHistory,
} from './directHarnessRuntimeHistory';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { durableSessionOperations } from './durableSessionOperations';

export const createRunExternalOperation =
  <TContext extends object | undefined>(scope: LaneRuntimeScope<TContext>) =>
  async <T>(
    work: (signal: AbortSignal) => Promise<T>,
    { signal, waitMs = 0 }: { signal?: AbortSignal; waitMs?: number } = {},
  ): Promise<T> => {
    if (!Number.isFinite(waitMs) || waitMs < 0) throw new RangeError('waitMs must be finite and non-negative');
    const deadline = Date.now() + waitMs;
    const pendingFollowUp = async () => {
      if (waitMs === 0 || scope.state.agentLocked) return false;
      const record = await scope.readRecord();
      return !record.paused && record.held.some((q) => !q.cohort || q.cohort.conversationId === scope.conversation.id);
    };
    for (;;) {
      // Read before checking, so a release published during the checks is never missed.
      const epoch = scope.laneEpoch;
      if (waitMs === 0) scope.guardUserAdmission();
      signal?.throwIfAborted();
      if (scope.state.disposed || scope.disposePromise) throw new Error('Direct harness is disposed');
      const busy = (await scope.nativeExecution()) || (await pendingFollowUp());
      signal?.throwIfAborted();
      if (scope.state.disposed || scope.disposePromise) throw new Error('Direct harness is disposed');
      // Claim synchronously after every await, so simultaneous external calls cannot both own the lane.
      if (!busy && !scope.switchGate?.owner && !scope.external && !scope.admissionBusy()) {
        scope.external = crypto.randomUUID();
        let admitted = false;
        try {
          const changed = (await scope.nativeExecution()) || (await pendingFollowUp());
          signal?.throwIfAborted();
          if (scope.state.disposed || scope.disposePromise) throw new Error('Direct harness is disposed');
          if (waitMs > 0 && Date.now() >= deadline) throw new PoHeadlessToolBusyError();
          admitted = !changed && !scope.admissionBusy();
        } finally {
          if (!admitted) {
            scope.external = undefined;
            if (!(await scope.nativeExecution())) await scope.flushToolBoundary();
            void scope.dispatch().catch((error) => scope.emit({ type: 'error', error: String(error) }));
          }
        }
        if (admitted) break;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new PoHeadlessToolBusyError();
      if (scope.laneEpoch !== epoch) continue;
      // ponytail: wakes on publish, not FIFO. The bounded poll covers busy sources that release without publishing.
      await waitForLaneChange(scope, signal, Math.min(100, remaining));
    }
    const abortController = new AbortController();
    scope.externalAbort = abortController;
    try {
      await scope.publish();
      return await scope.writable(() => work(abortController.signal));
    } finally {
      scope.external = undefined;
      scope.externalAbort = undefined;
      // Disposal already woke waiters and may have closed the harness while work was running.
      if (!scope.disposePromise) {
        await scope.flushToolBoundary();
        await scope.publish();
        void scope.dispatch().catch((error) => scope.emit({ type: 'error', error: String(error) }));
      }
    }
  };

export async function waitForLaneChange<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  signal: AbortSignal | undefined,
  delay: number,
) {
  await awaitWithContext(
    runPoBoundaryPromise(
      Effect.callback<void>((resume) => {
        const wake = () => {
          clearTimeout(timer);
          scope.laneWaiters.delete(wake);
          resume(Effect.void);
        };
        scope.laneWaiters.add(wake);
        const timer = setTimeout(wake, delay);
        return Effect.sync(() => {
          clearTimeout(timer);
          scope.laneWaiters.delete(wake);
        });
      }),
    ),
    signal ? withAbortSignal(signal, scope.context) : scope.context,
  );
}

async function appendCustomEntry<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  customType: string,
  data: unknown,
  once?: { requestId: string; conversationId?: string },
  entryOptions?: { metadata?: EntryMetadata },
): Promise<string> {
  if (once && (typeof once.requestId !== 'string' || !once.requestId.trim()))
    throw new TypeError('Custom entry requestId must be a non-empty string.');
  const metadata = normalizeEntryMetadata(entryOptions?.metadata);
  const lane = scope.conversation;
  const target = once?.conversationId === undefined ? lane.id : nativeId<ConversationId>(once.conversationId);
  const payload = data === undefined ? undefined : customEntryJson(customType, data);
  // Keep the same notification's input receipt independent of its bookkeeping write.
  const key = once ? 'po:custom-entry:' + once.requestId : undefined;
  return scope.writable(() =>
    lane.commit(async (tx) => {
      if (key !== undefined) {
        if (target !== lane.id) {
          const branch = await tx.conversation(target);
          if (scope.attached || !branch || branch.owner || !(await tx.doc(FormerMainBranchDoc, target)).formerMain)
            throw new Error('Custom entry target is not a former main branch of this session.');
        }
        const receipt = await tx.submissionByRequest(target, key);
        if (scope.state.disposed || scope.conversation !== lane)
          throw new Error('Custom entry lane is no longer active.');
        if (receipt) {
          const stored =
            receipt.type === 'write' && receipt.status === 'done' && receipt.entry !== undefined
              ? await tx.entry(receipt.entry)
              : undefined;
          if (
            !stored ||
            stored.conversationId !== target ||
            stored.kind !== customType ||
            JSON.stringify(stored.data) !== JSON.stringify(payload) ||
            JSON.stringify(stored.metadata) !== JSON.stringify(metadata)
          )
            throw new Error('Custom entry requestId conflict.');
          return String(stored.id);
        }
      }
      const entry = await tx.appendEntry(target, {
        kind: customType,
        ...(payload === undefined ? {} : { data: payload }),
        ...(metadata === undefined ? {} : { metadata }),
        ...(scope.options.entryProjectors?.[customType]
          ? {
              model: convertToLlm(
                scope.options.entryProjectors[customType]({
                  type: 'custom',
                  id: '',
                  parentId: null,
                  timestamp: Date.now(),
                  seq: 0,
                  customType,
                  ...(payload === undefined ? {} : { data: payload }),
                }),
              ),
            }
          : {}),
      });
      if (customType === PO_PROFILE_IDENTITY_ENTRY_TYPE) {
        // Same commit as the entry, so a page never sees one without the other. A repeated identity is
        // skipped: the page shows the same avatar, and session restarts do not grow the document.
        const history = await tx.doc(IdentityHistoryDoc, target);
        const identity = json(data ?? {});
        if (JSON.stringify(history.items.at(-1)?.data) !== JSON.stringify(identity))
          history.items.push({ seq: Number(entry.id), data: identity });
      }
      if (key !== undefined)
        await tx.createSubmission({
          conversationId: target,
          type: 'write',
          requestId: key,
          status: 'done',
          entry: entry.id,
        });
      return String(entry.id);
    }, scope.context),
  );
}

export const createLaneRuntimeOperations = <TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Pick<
  DirectHarnessRuntime<TContext>,
  | 'navigateTree'
  | 'clearQueue'
  | 'setName'
  | 'bindMetadataWriter'
  | 'setGroups'
  | 'setAssistant'
  | 'readSessionMetadata'
  | 'updateSessionMetadata'
  | 'readSessionIdentity'
  | 'readAgentSelection'
  | 'hasHeadMarker'
  | 'latestNativeCompaction'
  | 'abandonChildRun'
  | 'getSessionStats'
  | 'getContextUsage'
  | 'readResumeStatistics'
  | 'readMetadataIndex'
  | 'readEntriesById'
  | 'readBranchEdits'
  | 'findLatestCompactionBoundary'
  | 'scanHistory'
  | 'readCustomSnapshots'
  | 'tokenSnapshot'
  | 'customSnapshot'
  | 'getSessionUsage'
  | 'replaceTools'
  | 'replaceResources'
  | 'readResources'
  | 'runExternalOperation'
  | 'runAtToolBoundary'
  | 'appendCustomEntry'
  | 'appendCustomEntryOnce'
  | 'appendMessage'
  | 'registerCheckpointBoundary'
> => ({
  navigateTree: (targetId, navigationOptions) =>
    scope.runExternalOperation(async () => {
      scope.mainOnly();
      try {
        const allowOff = navigationOptions?.summarize !== true;
        if (scope.options.assistantParticipation) await assertAssistantOn(scope.options, allowOff);
        const expected = scope.conversation.id;
        // Pending batch receipts belong to this conversation and cannot move to a fork.
        if ((await scope.readRecord()).held.some((q) => q.cohort?.conversationId === expected))
          throw new Error('Resume the pending settle batch before changing conversation branches.');
        if (
          targetId !== null &&
          !(await scope.storage.storage.entry(scope.conversation.id, nativeId<EntryId>(targetId), scope.context))
        )
          throw new Error('Navigation target is not in the selected conversation');
        // The tip record alone: navigation never needs the whole branch in memory.
        const readTip = async () =>
          projectDurableEntries(
            (await scope.conversation.entries({ order: 'descending' }, 1, undefined, scope.context)).items,
          );
        const oldTip = (await readTip()).at(-1)?.id ?? null;
        await scope.deliver({ type: 'navigation_start' }, scope.context);
        scope.emit({ type: 'navigation_start', targetId });
        let summary = navigationOptions?.summary;
        if (navigationOptions?.summarize === true && summary === undefined) {
          const selected = (await scope.conversation.agent(scope.context)).model;
          const model = selected ? scope.models.getModel(selected.provider, selected.modelId) : undefined;
          if (!model) throw new Error('No model is selected for navigation summary');
          const instructions = navigationOptions.customInstructions;
          if (instructions !== undefined && typeof instructions !== 'string')
            throw new Error('Navigation instructions must be a string');
          const base =
            'Summarize this conversation for continuing work on another branch. Include decisions, progress, remaining work, and essential context. Return only the summary.';
          const messages: Message[] = [
            {
              role: 'system',
              content:
                navigationOptions.replaceInstructions === true
                  ? (instructions ?? base)
                  : [base, instructions].filter(Boolean).join('\n\n'),
              timestamp: Date.now(),
            },
            {
              role: 'user',
              content: JSON.stringify((await scope.conversation.context(scope.context)).messages),
              timestamp: Date.now(),
            },
          ];
          await scope.options.beforeModelRequest?.(
            { phase: 'request', model, prompt: messages, resources: scope.resources },
            scope.context,
          );
          const summaryContext = withAbortSignal(scope.externalAbort!.signal, scope.context);
          let answer: AssistantMessage;
          try {
            if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
            answer = await awaitWithContext(
              scope.models.complete(model, { messages }, { signal: scope.externalAbort!.signal }),
              summaryContext,
            );
          } catch (error) {
            if (scope.externalAbort?.signal.aborted) {
              await scope.deliver(
                { type: 'navigation_end', status: 'aborted', tipId: oldTip, fromTipId: oldTip },
                scope.context,
              );
              scope.emit({ type: 'navigation_end', status: 'aborted' });
              return { cancelled: true };
            }
            throw asHarnessError(error);
          }
          if (answer.stopReason === 'error' || answer.stopReason === 'aborted')
            throw new Error(answer.errorMessage ?? 'Navigation summary failed');
          summary = text(answer).trim();
          await scope.recordUsage(answer.usage, { details: { purpose: 'branch_summary' } });
        }
        if (scope.externalAbort?.signal.aborted) {
          await scope.deliver(
            { type: 'navigation_end', status: 'aborted', tipId: oldTip, fromTipId: oldTip },
            scope.context,
          );
          scope.emit({ type: 'navigation_end', status: 'aborted' });
          return { cancelled: true };
        }
        if (summary !== undefined && typeof summary !== 'string')
          throw new Error('Navigation summary must be a string');
        if (scope.options.assistantParticipation) await assertAssistantOn(scope.options, allowOff);
        const id = await navigateDurableConversation(
          scope.harness,
          expected,
          targetId === null ? null : nativeId<EntryId>(targetId),
          scope.context,
          typeof summary === 'string'
            ? {
                summary: {
                  kind: PO_ENTRY_KIND,
                  data: {
                    type: 'branch_summary',
                    summary,
                    fromId: targetId,
                    fromHook: navigationOptions?.summarize !== true,
                  },
                  model: [
                    {
                      role: 'user',
                      content: `<branch_summary>\n${summary}\n</branch_summary>`,
                      timestamp: Date.now(),
                    },
                  ],
                },
              }
            : undefined,
        );
        const agent = await scope.conversation.agent(scope.context);
        scope.conversation = (await scope.harness.conversation(id, scope.context))!;
        await scope.readTranscriptOrder(scope.context);
        scope.install();
        if (targetId === null)
          await scope.conversation.configure(
            {
              model: agent.model,
              thinkingLevel: agent.thinkingLevel,
              cwd: agent.cwd,
              tools: scope.offeredTools(),
              instructions: agent.instructions,
            },
            scope.context,
          );
        await scope.attach();
        const tip = await readTip();
        if (typeof navigationOptions?.label === 'string' && targetId !== null)
          await scope.harness.commit(async (tx) => {
            (await tx.doc(LabelsDoc)).labels[targetId] = navigationOptions.label as string;
          }, scope.context);
        for (const entry of tip)
          if (entry.type === 'branch_summary') await scope.deliver({ type: 'entry_appended', entry }, scope.context);
        const event: HarnessEvent = {
          type: 'navigation_end',
          status: 'completed',
          tipId: tip.at(-1)?.id ?? null,
          fromTipId: oldTip,
        };
        await scope.deliver(event, scope.context);
        scope.emit({ ...event });
        return { cancelled: false };
      } catch (error) {
        await scope.deliver(
          {
            type: 'navigation_end',
            status: 'failed',
            tipId: null,
            fromTipId: null,
            error: error instanceof Error ? error : new Error(String(error)),
          },
          scope.context,
        );
        scope.emit({ type: 'navigation_end', status: 'failed', error: String(error) });
        throw asHarnessError(error);
      }
    }),
  async clearQueue() {
    const selected = (await scope.readLifecycle()).queue;
    for (const item of selected) await scope.removeQueued(item.id);
    await scope.publish();
    return { steering: [], followUp: [] };
  },
  ...durableSessionOperations({
    harness: scope.harness,
    conversation: () => scope.conversation,
    context: scope.context,
    writable: scope.writable,
    mainOnly: scope.mainOnly,
    emit: scope.emit,
  }),
  getSessionStats: scope.getSessionStats,
  getContextUsage: scope.getContextUsage,
  readResumeStatistics: () => scope.projection.snapshots.statistics(scope.conversation.id, scope.context),
  readMetadataIndex: (filter) =>
    scope.projection.metadataIndex.read(
      scope.conversation.id,
      scope.context,
      filter === undefined ? undefined : checkEntryMetadataFilter(filter),
    ),
  readEntriesById: (entryIds) => readEntriesById(scope, entryIds),
  readBranchEdits: () => readBranchEdits(scope),
  findLatestCompactionBoundary: (atOrBeforeEntryId) => findLatestCompactionBoundary(scope, atOrBeforeEntryId),
  scanHistory: (query) => scanHistory(scope, query),
  readCustomSnapshots: () => scope.projection.snapshots.customEntries(scope.conversation.id, scope.context),
  tokenSnapshot: (customTypes = []) =>
    scope.projection.snapshots.tokens(scope.conversation.id, customTypes, scope.context),
  async customSnapshot(customType, validator) {
    if (validator) {
      const previous = scope.snapshotValidators.get(customType);
      if (!previous || previous.schemaId !== validator.schemaId || previous.accepts !== validator.accepts) {
        previous?.dispose();
        scope.snapshotValidators.set(customType, {
          ...validator,
          dispose: scope.projection.snapshots.registerValidator(customType, validator.schemaId, validator.accepts),
        });
      }
    }
    return scope.projection.snapshots.custom(scope.conversation.id, customType, scope.context);
  },
  getSessionUsage: scope.getSessionUsage,
  async replaceTools(replacement) {
    scope.tools = replacement;
    scope.state.activeNames = new Set(scope.tools.map((t) => t.name));
    scope.install();
    await scope.writable(() => scope.conversation.configure({ tools: scope.offeredTools() }, scope.context));
  },
  async replaceResources(replacement) {
    scope.resources = replacement;
    scope.install();
  },
  async readResources() {
    return scope.resources;
  },
  runExternalOperation: scope.runExternalOperation,
  runAtToolBoundary: scope.runAtToolBoundary,
  appendCustomEntry: (customType, data, entryOptions) =>
    appendCustomEntry(scope, customType, data, undefined, entryOptions),
  appendCustomEntryOnce: (customType, data, requestId, conversationId, entryOptions) =>
    appendCustomEntry(scope, customType, data, { requestId, conversationId }, entryOptions),
  appendMessage: (message, requestId, entryOptions) =>
    requestId === undefined
      ? scope.appendMessage(message, undefined, entryOptions?.metadata)
      : scope.appendMessageOnce(message, requestId, entryOptions?.metadata),
  registerCheckpointBoundary(callback) {
    const registration = { active: true, callback };
    scope.checkpointBoundaries.add(registration);
    return {
      appendMessage: (message, messageOptions) =>
        scope.commitCheckpointMessage(
          registration,
          scope.conversation,
          message,
          scope.context,
          undefined,
          undefined,
          messageOptions,
        ),
      dispose() {
        registration.active = false;
        scope.checkpointBoundaries.delete(registration);
      },
    };
  },
});
