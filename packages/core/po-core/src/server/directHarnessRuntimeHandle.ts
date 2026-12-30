import { InboxDoc, type EntryId } from '@agimon-ai/po-agent';
import { poForbidden } from '@agimon-ai/po-contract';
import { AgentLockDoc, FastModeDoc, IdentityHistoryDoc, SessionMetadataDoc } from '@agimon-ai/po-persist';
import { CODEX_PROVIDER_ID } from '@agimon-ai/po-provider';
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai';

import { SETTLEMENT_PREFIX } from '../constants/agentSettled';
import {
  admitDeliveryTx,
  admitSelected,
  heldRequestId,
  lookupDeliveryReceipt,
  parseDeliveryReceiptsLedger,
} from '../services/durableQueue';
import { DeliveryReceiptsDoc, PromptReceiptsDoc } from '../services/durableQueue/docs';
import { lookupPromptReceipt } from '../services/durableQueue/promptReceipts';
import { CODEX_API } from '../services/modelDispatch';
import { sha256 } from '../services/runtimeIdentity';
import type { DirectHarnessRuntime } from '../types/server/directHarnessRuntime';
import { assertAssistantOn, canDispatchAssistantInput } from './directHarnessRuntimeAdmission';
import { laneAuthority } from './directHarnessRuntimeAuthority';
import { settingsMismatch } from './directHarnessRuntimeDispatch';
import { bindHostTerminatingCalls } from './directHarnessRuntimeDurable';
import {
  PO_ENTRY_KIND,
  asHarnessError,
  json,
  nativeId,
  projectDurableConversationEntries,
} from './directHarnessRuntimeHelpers';
import { createSubmitArbitrated } from './directHarnessRuntimeParticipation';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';
import { generationContext } from './generationGate';

export const createRemoveQueued =
  <TContext extends object | undefined>(
    scope: LaneRuntimeScope<TContext>,
  ): DirectHarnessRuntime<TContext>['removeQueued'] =>
  async (id) => {
    // Claim on the mutation line, where a concurrent dispatch marks its handoff.
    const held = await scope.changeRecord((r, tx) => {
      if (scope.handingOff.has(id)) return 'in_flight' as const;
      const index = r.held.findIndex((q) => q.id === id && q.explicitQueue);
      if (index === -1) return 'not_held' as const;
      const cohort = r.held[index]!.cohort;
      if (cohort) tx?.settleSubmission(cohort.submissionId, { status: 'unanswered', reason: 'aborted' });
      r.held.splice(index, 1);
      if (r.replacementId === id) delete r.replacementId;
      return 'removed' as const;
    });
    if (held === 'in_flight') return held;
    if (held === 'not_held') {
      // A handed-off input already belongs to pi.inbox and runs at its next boundary.
      const accepted = await scope.storage.storage.submissionByRequest(
        scope.conversation.id,
        heldRequestId(id),
        scope.context,
      );
      if (!accepted) return 'not_found';
      return accepted.status === 'queued' ? 'in_flight' : 'already_consumed';
    }
    scope.receipts.get(id)?.settle('removed');
    await scope.publish();
    return 'removed';
  };
export const createLaneRuntimeHandle = <TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Pick<
  DirectHarnessRuntime<TContext>,
  | 'assistantParticipation'
  | 'ownsQueued'
  | 'ownsOperation'
  | 'placedDeliveryEntry'
  | 'sessionId'
  | 'laneName'
  | 'harnessId'
  | 'session'
  | 'harness'
  | 'lane'
  | 'conversationId'
  | 'exited'
  | 'storageQuarantined'
  | 'completeModel'
  | 'onPresentationFrame'
  | 'onEvent'
  | 'stop'
  | 'readEntries'
  | 'readEntriesFrom'
  | 'scanEntries'
  | 'readIdentities'
  | 'getContextMessages'
  | 'readLifecycle'
  | 'showSettlementHook'
  | 'bindHostTerminatingCalls'
  | 'dispatchCommand'
  | 'listCommands'
  | 'runIfIdle'
  | 'readState'
  | 'enqueueAutomatic'
  | 'submitArbitrated'
  | 'submitDelivery'
  | 'lookupPromptReceipt'
  | 'lookupDeliveryReceipt'
  | 'removeQueued'
  | 'promoteQueued'
  | 'resumeQueue'
  | 'recoverAdmission'
  | 'recover'
  | 'setFastMode'
  | 'agentLocked'
  | 'setAgentLock'
  | 'setModel'
  | 'availableModels'
  | 'availableThinkingLevels'
  | 'setThinkingLevel'
  | 'setSteeringMode'
  | 'setFollowUpMode'
> => ({
  ...laneAuthority(scope),
  async placedDeliveryEntry(receiptId) {
    const conversationId = scope.conversation.id;
    const submission = await scope.storage.storage.submissionByRequest(
      conversationId,
      heldRequestId(receiptId),
      scope.context,
    );
    if (
      submission?.type !== 'input' ||
      submission.status !== 'placed' ||
      submission.conversationId !== conversationId ||
      scope.conversation.id !== conversationId
    )
      return undefined;
    return String(submission.entry);
  },
  assistantParticipation: scope.options.assistantParticipation,
  sessionId: scope.sessionId,
  laneName: scope.laneName,
  harnessId: scope.options.harnessId ?? `${scope.sessionId}:${scope.laneName}`,
  session: scope.harness,
  harness: scope.harness,
  get lane() {
    return scope.conversation;
  },
  get conversationId() {
    return String(scope.conversation.id);
  },
  exited: scope.exited,
  get storageQuarantined() {
    return scope.state.quarantined;
  },
  completeModel: scope.models.complete?.bind(scope.models),
  onPresentationFrame(listener) {
    scope.listeners.add(listener);
    return () => scope.listeners.delete(listener);
  },
  onEvent(listener) {
    scope.eventListeners.add(listener);
    return () => scope.eventListeners.delete(listener);
  },
  stop() {
    void scope.dispose().catch((error) => scope.emit({ type: 'error', error: String(error) }));
  },
  readEntries: scope.readEntries,
  async readEntriesFrom(seq) {
    const lane = scope.conversation;
    const minEntryId = nativeId<EntryId>(String(seq));
    const entries = await projectDurableConversationEntries(lane, scope.context, minEntryId);
    if (entries.length > 0 && minEntryId > 0) {
      // The range projection starts with a null parent; restore the full branch's raw predecessor.
      const previous = await lane.entries({ maxEntryId: (minEntryId - 1) as EntryId }, 1, undefined, scope.context);
      const parentId = previous.items[0] === undefined ? null : String(previous.items[0].id);
      for (const entry of entries) {
        if (entry.seq !== entries[0]!.seq) break;
        entry.parentId = parentId;
      }
    }
    return { entries, leafId: entries.at(-1)?.id ?? null };
  },
  async scanEntries(query, limit, cursor, scanContext) {
    const page = await scope.conversation.entries(query, limit, cursor, scanContext);
    return {
      ...page,
      items: page.items.map((entry) => {
        const { data } = entry;
        if (
          entry.kind !== PO_ENTRY_KIND ||
          !data ||
          typeof data !== 'object' ||
          (!('operationActor' in data) && !('operationModelPrompt' in data))
        )
          return entry;
        const { operationActor: _operationActor, operationModelPrompt: _operationModelPrompt, ...display } = data;
        return { ...entry, data: display };
      }),
    };
  },
  readIdentities: (readContext) => scope.harness.snapshot(IdentityHistoryDoc, scope.conversation.id, readContext),
  async getContextMessages() {
    const assertReadable = () => {
      if (scope.state.disposed || scope.state.quarantined)
        throw new Error('Direct harness context is unavailable', { cause: scope.state.failure });
    };
    assertReadable();
    const lane = scope.conversation;
    const view = await lane.context(scope.context);
    assertReadable();
    const messages = scope.restoreCustomContextMessages(view.messages, view);
    assertReadable();
    return structuredClone(messages);
  },
  readLifecycle: scope.readLifecycle,
  showSettlementHook(name) {
    // Avoid flashing a notice or publishing extra snapshots for fast listeners.
    const hook = { name };
    const publish = () => {
      if (scope.state.disposed || scope.disposePromise) return;
      void scope
        .publish()
        .catch((error) => scope.emit({ type: 'error', code: 'lifecycle_update', error: String(error) }));
    };
    const timer = setTimeout(() => {
      if (!scope.settling) return;
      scope.settlementHook = hook;
      publish();
    }, 500);
    return () => {
      clearTimeout(timer);
      if (scope.settlementHook !== hook) return;
      scope.settlementHook = undefined;
      publish();
    };
  },
  ...(scope.attached ? {} : { bindHostTerminatingCalls: (bind) => bindHostTerminatingCalls(scope, bind) }),
  dispatchCommand: scope.dispatchCommand,
  listCommands: () => [...(scope.options.listCommands?.() ?? [])],
  async runIfIdle(action) {
    if (
      scope.state.disposed ||
      scope.state.quarantined ||
      scope.releaseAdmissions > 0 ||
      scope.admissionBusy() ||
      scope.external
    )
      return false;
    const revision = scope.admissionRevision;
    const [snapshot, inspected] = await Promise.all([scope.runtime.readState(), scope.harness.inspect(scope.context)]);
    // No await between this authoritative fence and the host's unregister callback.
    if (
      revision !== scope.admissionRevision ||
      scope.state.disposed ||
      scope.state.quarantined ||
      scope.releaseAdmissions > 0 ||
      scope.admissionBusy() ||
      scope.external ||
      snapshot.isIdle !== true ||
      Number(snapshot.pendingMessageCount) !== 0 ||
      scope.nextTurnMessages.length > 0 ||
      scope.deferredInternalCount > 0 ||
      inspected.tasks.some(({ record, state }) => {
        if (scope.attached !== undefined && record.conversationId !== scope.conversation.id) return false;
        // Only a persisted timer can resume a sleeping task after teardown.
        if (state.kind === 'sleeping') return state.until === undefined || scope.platform.agentWake === undefined;
        return state.kind !== 'blocked';
      })
    )
      return false;
    action();
    return true;
  },
  async readState() {
    const lifecycle = await scope.readLifecycle();
    const agent = await scope.conversation.agent(scope.context);
    const metadata = await scope.harness.snapshot(SessionMetadataDoc, scope.context);
    const stats = await scope.projection.snapshots.statistics(scope.conversation.id, scope.context);
    const inbox = await scope.harness.snapshot(InboxDoc, scope.conversation.id, scope.context);
    const held = (await scope.readRecord()).held.filter(
      (q) => !q.cohort || q.cohort.conversationId === scope.conversation.id,
    ).length;
    const nativePending = inbox?.items.filter((item) => item.mode !== 'write').length ?? 0;
    return json({
      sessionId: scope.sessionId,
      sessionName: metadata?.name,
      model: agent.model ? { provider: agent.model.provider, id: agent.model.modelId } : undefined,
      thinkingLevel: agent.thinkingLevel,
      isIdle: !(await scope.execution()) && !scope.admissionBusy(),
      isStreaming: lifecycle.operation?.kind === 'run',
      isCompacting: lifecycle.operation?.kind === 'compaction',
      operationId: lifecycle.operation?.id,
      isSettling: lifecycle.operation?.id.startsWith(SETTLEMENT_PREFIX),
      executionStatus: lifecycle.operation?.status,
      fastMode: scope.state.fastMode,
      agentLocked: scope.state.agentLocked,
      queuePaused: lifecycle.paused,
      queueRevision: lifecycle.revision,
      steeringMode: scope.settings.steeringMode ?? 'one-at-a-time',
      followUpMode: scope.settings.followUpMode ?? 'one-at-a-time',
      autoCompactionEnabled: scope.settings.compaction?.enabled ?? true,
      messageCount: stats?.complete ? stats.messageCount : undefined,
      pendingMessageCount: held + nativePending + scope.nextTurnMessages.length + scope.deferredInternalCount,
    }) as Record<string, unknown>;
  },
  enqueueAutomatic: async (value, images, actor, displayedRevisions) => {
    scope.assertUnlocked();
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    return scope.enqueue(
      value,
      images,
      'nextRun',
      true,
      await scope.humanEntry(value, images, actor),
      displayedRevisions,
    );
  },
  submitArbitrated: createSubmitArbitrated(scope),
  submitDelivery: async (request, actorKey, actor) => {
    scope.assertUnlocked();
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    const trimmed = request.message.trim();
    if (!trimmed) throw new Error('Delivery message must not be empty.');
    if (trimmed.startsWith('/')) throw new Error('Slash commands cannot be queued via po.session.delivery@1.');
    const payloadDigest = sha256(JSON.stringify([request.intent, request.message]));
    const entry = await scope.humanEntry(request.message, undefined, actor);
    const receiptId = crypto.randomUUID();
    const { response, admittedNew } = await scope.writable(() =>
      scope.harness.commit(async (tx) => {
        if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
        return admitDeliveryTx(tx, {
          actorKey,
          intent: request.intent,
          clientRequestId: request.clientRequestId,
          payloadDigest,
          message: request.message,
          expiresAt: request.expiresAt,
          receiptId,
          entry,
          now: Date.now(),
        });
      }, scope.context),
    );
    if (admittedNew) {
      await scope.publish();
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
    }
    return response;
  },
  lookupPromptReceipt: async (clientRequestId, actorKey) => {
    const doc = await scope.harness.snapshot(PromptReceiptsDoc, scope.context);
    return lookupPromptReceipt(doc?.receipts ?? [], { clientRequestId, actorKey }, Date.now());
  },
  lookupDeliveryReceipt: async (request, actorKey) => {
    const doc = await scope.harness.snapshot(DeliveryReceiptsDoc, scope.context);
    const ledger = parseDeliveryReceiptsLedger(doc?.json);
    return lookupDeliveryReceipt(ledger, {
      actorKey,
      clientRequestId: request.clientRequestId,
      expiresAt: request.expiresAt,
      now: Date.now(),
    });
  },
  removeQueued: scope.removeQueued,
  async promoteQueued(id, operationId, displayedRevisions) {
    scope.guardUserAdmission();
    scope.assertUnlocked();
    if (scope.options.assistantParticipation) await assertAssistantOn(scope.options);
    if (scope.switchGate || scope.handingOff.has(id)) return 'in_flight';
    const result = await scope.admitUser(() =>
      scope.writable(async () => {
        try {
          return await scope.harness.commit(async (tx) => {
            if (!(await canDispatchAssistantInput(scope.options, id))) throw poForbidden('Waiting message unavailable');
            return admitSelected(
              tx,
              scope.conversation.id,
              { id, operationId },
              scope.settings,
              false,
              (item) =>
                !scope.switchGate &&
                !settingsMismatch(scope, displayedRevisions) &&
                !settingsMismatch(scope, item.displayedRevisions),
            );
          }, scope.context);
        } catch (error) {
          // A lost acknowledgement can follow a durable commit; the stable request ID tells which.
          if (await scope.storage.storage.submissionByRequest(scope.conversation.id, heldRequestId(id), scope.context))
            return 'promoted' as const;
          throw asHarnessError(error);
        }
      }),
    );
    if (typeof result === 'string' && result !== 'promoted') {
      await scope.publish();
      return result;
    }
    // A raw commit does not enable task scheduling the way Conversation.submit() does.
    // The committed turn outlives the promotion request and needs its own plugin leases.
    generationContext.run(undefined, () => scope.harness.resume());
    await scope.publish();
    return 'promoted';
  },
  recoverAdmission: () => scope.recover('admission'),
  recover: () => scope.recover(),
  async setFastMode(enabled) {
    scope.mainOnly();
    if (enabled) {
      const selected = (await scope.conversation.agent(scope.context)).model;
      const model = selected ? scope.models.getModel(selected.provider, selected.modelId) : undefined;
      if (model?.api !== CODEX_API || model.provider !== CODEX_PROVIDER_ID)
        throw new Error('Fast mode requires an OpenAI Codex model');
    }
    await scope.writable(() =>
      scope.harness.commit(async (tx) => {
        (await tx.doc(FastModeDoc)).enabled = enabled;
        await tx.appendEntry(scope.conversation.id, {
          kind: 'po.fast-mode',
          data: { version: 1, enabled, sessionId: scope.sessionId },
        });
      }, scope.context),
    );
    scope.state.fastMode = enabled;
    scope.emit({ type: 'fast_mode_changed', enabled });
  },
  agentLocked: () => scope.state.agentLocked,
  async setAgentLock(locked) {
    scope.mainOnly();
    if (typeof locked !== 'boolean') throw new Error('Agent lock must be a boolean.');
    await scope.writable(() =>
      scope.harness.commit(async (tx) => {
        (await tx.doc(AgentLockDoc)).locked = locked;
      }, scope.context),
    );
    scope.state.agentLocked = locked;
    scope.emit({ type: 'agent_lock_changed', locked });
    const participation = await scope.options.assistantParticipation?.();
    if (participation === 'off') return;
    if (!locked) {
      if (participation === 'pending-off') return;
      void scope.dispatch().catch((error) => scope.emit({ type: 'error', code: 'dispatch', error: String(error) }));
      return;
    }
    // Only a local agent run stops; a remote MCP operation keeps running.
    const current = await scope.execution();
    if (current?.kind === 'run' && !current.id.startsWith(SETTLEMENT_PREFIX)) await scope.abort(current.id);
  },
  async setModel(model) {
    const previous = (await scope.conversation.agent(scope.context)).model;
    if (!scope.models.getModel(model.provider, model.id))
      throw new Error(`Model not found: ${model.provider}/${model.id}`);
    await scope.writable(() =>
      scope.conversation.configure({ model: { provider: model.provider, modelId: model.id } }, scope.context),
    );
    if (previous?.provider !== model.provider || previous.modelId !== model.id) {
      const stats = await scope.projection.snapshots.statistics(scope.conversation.id, scope.context);
      scope.windowResetThrough = stats?.latestEntryId ?? 0;
    }
    await scope.deliver(
      {
        type: 'config_update',
        property: 'model',
        value: { provider: model.provider, modelId: model.id },
        previous,
      },
      scope.context,
    );
    scope.emit({ type: 'model_select', model });
  },
  availableModels: () => scope.models.getAvailable(),
  async availableThinkingLevels() {
    const agent = await scope.conversation.agent(scope.context);
    const model = agent.model ? scope.models.getModel(agent.model.provider, agent.model.modelId) : undefined;
    if (!model) throw new Error('No model is selected');
    return getSupportedThinkingLevels(model);
  },
  async setThinkingLevel(level) {
    await scope.writable(() => scope.conversation.configure({ thinkingLevel: level }, scope.context));
    scope.emit({
      type: 'thinking_level_changed',
      level: (await scope.conversation.agent(scope.context)).thinkingLevel,
    });
  },
  async setSteeringMode(mode) {
    scope.settings = { ...scope.settings, steeringMode: mode };
  },
  async setFollowUpMode(mode) {
    scope.settings = { ...scope.settings, followUpMode: mode };
  },
});
