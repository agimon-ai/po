import { DEFAULT_COMPACTION_POLICY } from '@agimon-ai/po-agent';
import type { ActiveToolCompactionBoundary, EntryId, EntryRecord } from '@agimon-ai/po-agent';
import { projectDurableEntries } from '@agimon-ai/po-agent/sessionFormat';

import type { JsonValue } from '../schemas/sessionProtocol';
import type { CompactionSummarySource, DirectHarnessCompaction } from '../types/server/directHarnessAgentTypes';
import type { LaneRuntimeScope } from './directHarnessRuntimeScope';

export interface ActiveToolSummaryResult {
  readonly summary: string;
  readonly summarized: number;
  readonly model: string;
}

export interface ActiveToolSummaryAuthority {
  readonly conversationId: string;
  readonly callId: string;
  readonly summaryAttempt: string;
  readonly signal: AbortSignal;
  readonly summarize: (boundary: {
    readonly firstKept: string;
    readonly windowEntries: readonly unknown[];
    readonly branchEdits?: ReadonlyMap<string, Record<string, unknown>> | readonly unknown[];
  }) => Promise<ActiveToolSummaryResult>;
  result?: { readonly summarized: number; readonly model: string };
  failure?: unknown;
  disposed: boolean;
}

type CanPlaceSummary = (attempt: string, placing: boolean) => boolean;

interface ActiveToolRegistryEntry {
  readonly authorities: Map<string, ActiveToolSummaryAuthority>;
  previousCanPlaceSummary: CanPlaceSummary | undefined;
  wrapper: CanPlaceSummary | undefined;
}

const activeToolRegistries = new WeakMap<object, ActiveToolRegistryEntry>();

function registryFor(scope: object): ActiveToolRegistryEntry {
  let entry = activeToolRegistries.get(scope);
  if (!entry) {
    entry = { authorities: new Map(), previousCanPlaceSummary: undefined, wrapper: undefined };
    activeToolRegistries.set(scope, entry);
  }
  return entry;
}

function isAuthorityValid<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  authority: ActiveToolSummaryAuthority,
): boolean {
  return (
    !authority.disposed &&
    scope.disposePromise === undefined &&
    !scope.attached &&
    authority.conversationId === String(scope.conversation.id) &&
    !authority.signal?.aborted
  );
}

function checkActiveToolSummary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  attempt: string,
): boolean | undefined {
  const entry = activeToolRegistries.get(scope);
  if (!entry) return undefined;
  const authority = entry.authorities.get(attempt);
  if (!authority) return undefined;
  return isAuthorityValid(scope, authority);
}

/** Look up and validate active-tool summary authority without touching settings-switch state. */
export function resolveActiveToolSummary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  activeTool: ActiveToolCompactionBoundary,
): ActiveToolSummaryAuthority | undefined {
  const entry = activeToolRegistries.get(scope);
  const authority = entry?.authorities.get(activeTool.summaryAttempt);
  if (!authority) return undefined;
  if (authority.callId !== activeTool.callId) return undefined;
  return isAuthorityValid(scope, authority) ? authority : undefined;
}

/** Dedicated active-tool `beforeCompact` handler: never invokes native fallback or `recordFallback()`. */
export async function runActiveToolBeforeCompact<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  input: {
    readonly activeTool: ActiveToolCompactionBoundary;
    readonly firstKept: EntryId;
    readonly entries: readonly EntryRecord[];
  },
  taskId: string,
  abortSignal?: AbortSignal,
): Promise<{ kind: 'summary'; summary: string }> {
  const authority = resolveActiveToolSummary(scope, input.activeTool);
  if (!authority) {
    throw Object.assign(new Error('Active-tool compaction summary authority is missing, revoked, or disposed.'), {
      code: 'SUMMARY_ATTEMPT_REVOKED',
    });
  }
  if (abortSignal?.aborted) {
    scope.compactionMetaByTaskId.delete(taskId);
    abortSignal.throwIfAborted();
  }
  if (authority.signal.aborted) {
    scope.compactionMetaByTaskId.delete(taskId);
    authority.signal.throwIfAborted();
  }
  let summaryResult: ActiveToolSummaryResult;
  try {
    summaryResult = await authority.summarize({
      firstKept: String(input.firstKept),
      windowEntries: projectDurableEntries(input.entries),
    });
  } catch (error) {
    authority.failure = error;
    scope.compactionMetaByTaskId.delete(taskId);
    throw error;
  }
  if (abortSignal?.aborted) {
    scope.compactionMetaByTaskId.delete(taskId);
    abortSignal.throwIfAborted();
  }
  if (authority.signal.aborted) {
    scope.compactionMetaByTaskId.delete(taskId);
    authority.signal.throwIfAborted();
  }
  if (authority.disposed) {
    throw Object.assign(new Error('Active-tool compaction summary authority was revoked during summarization.'), {
      code: 'SUMMARY_ATTEMPT_REVOKED',
    });
  }
  if (!summaryResult || typeof summaryResult.summary !== 'string' || !summaryResult.summary.trim()) {
    const error = new Error('Active-tool compaction returned an empty summary.');
    authority.failure = error;
    throw error;
  }
  authority.result = { summarized: summaryResult.summarized, model: summaryResult.model };
  scope.recordCompactionMeta(taskId, {
    source: 'po_autocompact',
    fromHook: true,
    ...(typeof summaryResult.model === 'string' && summaryResult.model ? { model: summaryResult.model } : {}),
  });
  return { kind: 'summary', summary: summaryResult.summary };
}

/** Record compaction hook metadata without altering native fallback behavior. */
export function recordCompactionPatchMeta<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  taskId: string,
  source: CompactionSummarySource,
  compaction: { readonly model?: string; readonly tokensBefore?: number; readonly details?: JsonValue },
): void {
  scope.recordCompactionMeta(taskId, {
    source,
    fromHook: true,
    ...(typeof compaction.model === 'string' && compaction.model ? { model: compaction.model } : {}),
    ...(typeof compaction.tokensBefore === 'number' &&
    Number.isFinite(compaction.tokensBefore) &&
    compaction.tokensBefore > 0
      ? { tokensBefore: compaction.tokensBefore }
      : {}),
    ...(compaction.details === undefined ? {} : { details: compaction.details }),
  });
}

function installActiveToolCanPlaceSummary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  registry: ActiveToolRegistryEntry,
): void {
  const current = scope.settings.canPlaceSummary;
  if (registry.wrapper && current === registry.wrapper) return;
  registry.previousCanPlaceSummary = current;
  const wrapper: CanPlaceSummary = (attempt, placing) => {
    const active = checkActiveToolSummary(scope, attempt);
    if (active !== undefined) return active;
    return registry.previousCanPlaceSummary?.(attempt, placing) ?? false;
  };
  registry.wrapper = wrapper;
  scope.settings = { ...scope.settings, canPlaceSummary: wrapper };
}

function uninstallActiveToolCanPlaceSummary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  registry: ActiveToolRegistryEntry,
): void {
  if (registry.authorities.size > 0) return;
  if (registry.wrapper && scope.settings.canPlaceSummary === registry.wrapper) {
    scope.settings = { ...scope.settings, canPlaceSummary: registry.previousCanPlaceSummary };
  }
  registry.previousCanPlaceSummary = undefined;
  registry.wrapper = undefined;
}

function abortError(signal?: AbortSignal, fallback = 'Active-tool compaction was aborted.'): Error {
  if (signal?.aborted) {
    return signal.reason instanceof Error
      ? signal.reason
      : new DOMException('The operation was aborted.', 'AbortError');
  }
  return new Error(fallback);
}

/** Active only during this admission. A queued write can outlive a settings snapshot. */
export function authorizeSummary<TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
  {
    summaryAttempt = crypto.randomUUID(),
    switchSignal,
    beginSummaryCommit,
  }: Parameters<LaneRuntimeScope<TContext>['startManualCompaction']>[2],
) {
  const gate = scope.switchGate;
  const owner = gate?.owner;
  const canPlaceSummary = (attempt: string, placing: boolean): boolean => {
    const active = checkActiveToolSummary(scope, attempt);
    if (active !== undefined) return active;
    const isCurrent =
      scope.settings.canPlaceSummary === canPlaceSummary ||
      activeToolRegistries.get(scope)?.previousCanPlaceSummary === canPlaceSummary;
    return (
      isCurrent &&
      attempt === summaryAttempt &&
      scope.switchGate === gate &&
      !!owner &&
      gate?.owner === owner &&
      !switchSignal?.aborted &&
      (!placing || !beginSummaryCommit || beginSummaryCommit())
    );
  };
  scope.settings = { ...scope.settings, canPlaceSummary };
  return summaryAttempt;
}

export const compactionControls = <TContext extends object | undefined>(
  scope: LaneRuntimeScope<TContext>,
): Pick<DirectHarnessCompaction, 'switchCheckpoint' | 'compact' | 'admitCompact' | 'compactActiveTool'> => ({
  async switchCheckpoint(attempt) {
    const marker = await scope.conversation.latestHeadMarker(undefined, scope.context);
    const data = marker?.data;
    return marker?.kind === 'pi.compaction' &&
      data &&
      typeof data === 'object' &&
      'summaryAttempt' in data &&
      data.summaryAttempt === attempt
      ? String(marker.id)
      : undefined;
  },
  async compact(instructions, clear = false) {
    if (instructions?.startsWith('[po-settings-switch]')) throw new Error('Reserved switch instructions.');
    const admitted = await scope.startManualCompaction(instructions, clear, { allowNoopShortCircuit: false });
    if (admitted.status === 'noop') return;
    const settled = await admitted.settledWithRaw;
    if (settled.outcome.status === 'failed') {
      throw new Error(`Compaction failed: ${settled.outcome.error}`, { cause: settled.rawOutcome });
    }
  },
  async admitCompact(instructions, compactOptions) {
    const clear = compactOptions?.clear === true;
    // The public manual command also accepts arbitrary instructions and a command ID.
    // Neither grants ownership of the pending switch reservation.
    if (
      instructions?.startsWith('[po-settings-switch]') &&
      (clear || !scope.switchGate?.owner || scope.switchGate.owner !== compactOptions?.switchOperationId)
    )
      throw new Error('Reserved switch instructions.');
    const admitted = await scope.startManualCompaction(instructions, clear, {
      ...compactOptions,
      allowNoopShortCircuit: !clear,
    });
    if (admitted.status === 'noop') return admitted;
    return {
      status: 'accepted',
      taskId: admitted.taskId,
      settled: admitted.settledWithRaw.then((result) => result.outcome),
    };
  },
  async compactActiveTool(request) {
    if (scope.attached) throw new Error('Active-tool compaction runs on the main lane only.');
    if (scope.disposePromise !== undefined) throw new Error('The session is closed.');
    if (typeof request.callId !== 'string' || !request.callId.trim()) {
      throw new TypeError('Active-tool compaction requires a non-empty callId.');
    }
    if (typeof request.summaryAttempt !== 'string' || !request.summaryAttempt.trim()) {
      throw new TypeError('Active-tool compaction requires a non-empty summaryAttempt.');
    }
    if (typeof request.summarize !== 'function') {
      throw new TypeError('Active-tool compaction requires a summarize callback.');
    }
    if (request.signal.aborted) throw abortError(request.signal);
    const summaryAttempt = request.summaryAttempt;
    const registry = registryFor(scope);
    if (registry.authorities.has(summaryAttempt)) {
      throw new Error('An active-tool compaction with this summaryAttempt is already in flight.');
    }
    const authority: ActiveToolSummaryAuthority = {
      conversationId: String(scope.conversation.id),
      callId: request.callId,
      summaryAttempt,
      signal: request.signal,
      summarize: request.summarize,
      disposed: false,
    };
    registry.authorities.set(summaryAttempt, authority);
    installActiveToolCanPlaceSummary(scope, registry);
    try {
      const task = await scope.conversation.compactActiveTool(
        {
          callId: request.callId,
          summaryAttempt,
          ...(request.instructions === undefined ? {} : { instructions: request.instructions }),
        },
        scope.context,
      );
      const receipt = await scope.harness.waitForTask(task, scope.context);
      await scope.eventsSettled;
      const rawOutcome = receipt.state.outcome;
      if (rawOutcome.status === 'failed' || rawOutcome.status === 'faulted' || rawOutcome.status === 'orphaned') {
        if (authority.failure !== undefined) throw authority.failure;
        const reason = rawOutcome.status === 'orphaned' ? rawOutcome.reason : rawOutcome.error.message;
        const detail =
          rawOutcome.status !== 'orphaned' && rawOutcome.error.detail && typeof rawOutcome.error.detail === 'object'
            ? (rawOutcome.error.detail as { reason?: unknown }).reason
            : undefined;
        const error = new Error(reason.trim() || rawOutcome.status, { cause: rawOutcome });
        if (typeof detail === 'string' && detail) Object.assign(error, { code: detail });
        throw error;
      }
      if (rawOutcome.status === 'aborted') {
        throw abortError(request.signal);
      }
      const entryId = rawOutcome.status === 'completed' ? rawOutcome.result?.entryId : undefined;
      if (entryId === undefined) {
        throw new Error('Active-tool compaction did not commit a checkpoint.');
      }
      if (!authority.result) {
        throw new Error('Active-tool compaction completed without a validated summary result.');
      }
      return { entryId: String(entryId), summarized: authority.result.summarized, model: authority.result.model };
    } finally {
      authority.disposed = true;
      registry.authorities.delete(summaryAttempt);
      uninstallActiveToolCanPlaceSummary(scope, registry);
    }
  },
});

/** What `before_compaction` hooks receive for a compaction that starts from the whole context. */
export function compactionPreparation<TEntry, TMessage>(
  entries: TEntry[],
  messages: readonly TMessage[],
  input: { readonly firstKept: unknown; readonly toolRecovery?: unknown },
  policy: Partial<typeof DEFAULT_COMPACTION_POLICY> | undefined,
) {
  return {
    entries,
    messages: [...messages],
    tokensBefore: 0,
    retainedTail: [],
    firstKeptEntryId: String(input.firstKept),
    messagesToSummarize: [...messages],
    ...(input.toolRecovery ? { toolRecovery: true } : {}),
    turnPrefixMessages: [],
    isSplitTurn: false,
    fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() },
    settings: {
      enabled: policy?.enabled ?? DEFAULT_COMPACTION_POLICY.enabled,
      reserveTokens: policy?.reserveTokens ?? DEFAULT_COMPACTION_POLICY.reserveTokens,
      keepRecentTokens: policy?.keepRecentTokens ?? DEFAULT_COMPACTION_POLICY.keepRecentTokens,
    },
  };
}
