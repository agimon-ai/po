import { artifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_APPROVAL_CONTRACT } from '@agimon-ai/po-core/approval';
import { PO_CHILD_SESSION_CONTRACT } from '@agimon-ai/po-core/childSession';
import {
  PO_CONTEXT_CONTRIBUTIONS_CONTRACT,
  type PoContextContributionsService,
} from '@agimon-ai/po-core/contextContributions';
import {
  DEFAULT_COMPACTION_POLICY,
  type PoHeadlessExecutionContext,
  type PoHeadlessHook,
} from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, translateMessage } from '@agimon-ai/po-core/locale';
import {
  ModelPromptUnavailableError,
  PO_MODEL_PROMPTS_CONTRACT,
  type ModelPromptContext,
  type ModelPromptDefinition,
} from '@agimon-ai/po-core/modelPrompts';
import { parseModelChoice, PO_MODEL_TIERS_CONTRACT, type ModelChoiceTier } from '@agimon-ai/po-core/modelTiers';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { jsonBytes } from '@agimon-ai/po-core/sharedModels';
import type { PoFooterContributionHandle } from '@agimon-ai/po-ui/footer';
import { PO_UI_HUB_CONTRACT } from '@agimon-ai/po-ui/uiHub';
import { Cause, Effect, Path, FiberHandle, FiberSet, Semaphore } from 'effect';

import {
  ASSISTANT_IDLE_COMPACTION,
  ANCHOR_CUSTOM_TYPE,
  CHECKPOINT_MESSAGE_TYPE,
  CONTEXT_FILL_REMINDER_MILESTONES,
  CONTEXT_MESSAGE_TYPE,
  MAX_INVALID_CHECKPOINT_ATTEMPTS,
  RESUME_MESSAGE_TYPE,
  RUNTIME_STATE_MESSAGE_TYPE,
  STATE_CUSTOM_TYPE,
  STATE_VERSION,
} from '../../constants/autocompact';
import {
  FOOTER_ORDER,
  FOOTER_SOURCE,
  PLAN_DOCUMENT_ENTRY,
  SLOW_CONTEXT_HOOK_MS,
  STATUS_KEY,
} from '../../constants/runtime';
import { AutocompactCallbackFailure } from '../../dataTypes/autocompactErrors';
import type { AutocompactContextDetails, AutocompactMessage, AutocompactState } from '../../types/autocompact';
import {
  AUTOCOMPACT_CHECKPOINT_PROMPT,
  AUTOCOMPACT_CHILD_PROMPT,
  AUTOCOMPACT_MODEL_PROMPTS,
  autocompactRuntimeConfig,
  steeringEnvelope,
  formatRuntimeState,
  latestPlanSnapshot,
  readContextContributionsSnapshot,
  runtimeStateSnapshot,
} from '../autocompactRuntime';
import { AUTOCOMPACT_EVENT, type AutocompactEventAttributes } from '../autocompactTelemetry';
import { isHistoryEntry, mirrorCompactionHistory } from '../compactionHistory';
import {
  baselineUsageIsSettled,
  checkpointRequestDetails,
  checkpointSummaryFromEntry,
  contextDetailsFromUnknown,
  createInitialState,
  createRequestId,
  customMessage,
  effectiveThresholds,
  fileDetailsFromUnknown,
  fileOperationsFromMessages,
  isStructuredCheckpoint,
  latestCheckpointArtifactEntry,
  mergeFileDetails,
  parseCheckpointDecision,
  parseState,
  projectContextMessages,
  withCanonicalFileSections,
  type CompactionPolicyEntry,
} from '../compactionPolicy';
import { anchorChange, projectAnchors, resolveAnchors } from '../messageAnchors';
import type { AnchorBudget } from '../messageAnchors/type';
import { resolveModelTokenOverrides } from '../modelOverrides';
import { promptLineage, protocolLeak } from '../promptLineage';
import { parseModelReference } from '../summarizationModel';
import { resolveCuratedContext } from './curation';
import { incrementalSummary } from './incremental';
import { loadTaggedHistoryDigest } from './taggedHistory';
import type { ActiveToolSessionBridge, NativeAutocompactDependencies, NativeAutocompactRuntime } from './type';

const unwrapCallbackFailure = (error: unknown) => (error instanceof AutocompactCallbackFailure ? error.cause : error);

/** Exact canonical-prefix comparison refuses to apply summaries to edited or replaced evidence. */
function tailAfter(
  snapshot: readonly AutocompactMessage[],
  current: readonly AutocompactMessage[],
): AutocompactMessage[] | undefined {
  if (
    snapshot.length > current.length ||
    snapshot.some(
      (message, index) => message !== current[index] && JSON.stringify(message) !== JSON.stringify(current[index]),
    )
  )
    return undefined;
  return current.slice(snapshot.length);
}

function leaf(entries: readonly CompactionPolicyEntry[]): string {
  return (
    entries.findLast(
      (entry) =>
        entry.type !== 'custom' ||
        (entry.customType !== STATE_CUSTOM_TYPE && entry.customType !== CHECKPOINT_MESSAGE_TYPE),
    )?.id ?? 'root'
  );
}

function isSummaryInputTooLarge(
  error: unknown,
): error is { code: 'SUMMARY_INPUT_TOO_LARGE'; size?: unknown; limit?: unknown } {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === 'SUMMARY_INPUT_TOO_LARGE';
}

function revoked(error: unknown): boolean {
  return (
    error instanceof Error &&
    (('code' in error && error.code === 'SUMMARY_ATTEMPT_REVOKED') || error.name === 'AbortError')
  );
}

const makeWork = Effect.gen(function* () {
  const work = yield* FiberSet.make();
  const run = yield* FiberSet.runtimePromise(work)();
  const fork = yield* FiberSet.runtime(work)();
  const wait = yield* FiberSet.makeRuntimePromise();
  // One in-flight checkpoint and one idle attempt per session: starting another interrupts the previous one.
  const checkpoint = yield* FiberHandle.make();
  const idle = yield* FiberHandle.make();
  return {
    run,
    fork,
    drain: () => wait(FiberSet.awaitEmpty(work)),
    forkCheckpoint: yield* FiberHandle.runtime(checkpoint)(),
    clearCheckpoint: () => wait(FiberHandle.clear(checkpoint)),
    forkIdle: yield* FiberHandle.runtime(idle)(),
    clearIdle: () => wait(FiberHandle.clear(idle)),
  };
});

export const createNativeAutocompact = Effect.fnUntraced(function* (
  dependencies: NativeAutocompactDependencies,
  scope?: Pick<PoServerScopeService, 'resolve'>,
) {
  return buildRuntime(yield* Path.Path, yield* makeWork, dependencies, scope);
});

function buildRuntime(
  path: Path.Path,
  { run, fork, drain, forkCheckpoint, clearCheckpoint, forkIdle, clearIdle }: Effect.Success<typeof makeWork>,
  dependencies: NativeAutocompactDependencies,
  scope?: Pick<PoServerScopeService, 'resolve'>,
): NativeAutocompactRuntime {
  // Resolved per message: the language providers are optional and may rebind while the session runs.
  const t = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) =>
    scope?.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback, vars) ??
    translateMessage({}, undefined, key, fallback, vars);
  const composeModelPrompt = async <C extends ModelPromptContext>(definition: ModelPromptDefinition<C>, context: C) => {
    const service = scope?.resolve(PO_MODEL_PROMPTS_CONTRACT);
    if (!service) throw new ModelPromptUnavailableError(definition.id);
    return service.compose(definition, context);
  };
  const telemetry = dependencies.telemetry;
  let active = true;
  let generation = 0;
  let state: AutocompactState = createInitialState();
  let snapshot: AutocompactMessage[] | undefined;
  let snapshotNativeCompactionId: string | null | undefined;
  let previousSnapshot: AutocompactMessage[] | undefined;
  let rejectedSummary:
    | { messages: readonly AutocompactMessage[]; steering: string; protocol: string; previousSummary?: string }
    | undefined;
  let projectedBudget: { version: number; budget: AnchorBudget } | undefined;
  let context: PoHeadlessExecutionContext | undefined;
  let contributions: PoContextContributionsService | undefined;
  let unregisterAssistant: (() => void) | undefined;
  let unregisterBeforeDispose: (() => void) | undefined;
  let activeToolAttempt: { attemptId: string; version: number; toolCallId: string } | undefined;
  const reconciledSummaryAttempts = new Set<string>();
  let acknowledgedReminder: { version: number; cycle: number; milestone: number } | undefined;
  const resetContextFillReminder = () => {
    acknowledgedReminder = undefined;
  };
  const trustedAssistant = async (execution: PoHeadlessExecutionContext) =>
    (await execution.isTrustedAssistantSession?.()) === true;
  const lifecycleOf = (execution: PoHeadlessExecutionContext) => execution.session.lifecycle;
  // D2: automatic input never wakes a stopped, paused or switching conversation. An unreadable hold state fails closed.
  const fenced = async (execution: PoHeadlessExecutionContext) => {
    const lifecycle = lifecycleOf(execution);
    if (!lifecycle) return false;
    return lifecycle.holdState().then(
      (hold) => hold.stopped || hold.paused || hold.switchGate,
      () => true,
    );
  };
  // Full-transcript snapshots and summaries run under the host-wide compaction budget when the host provides one.
  const withPermit = <A>(execution: PoHeadlessExecutionContext, work: (signal?: AbortSignal) => Promise<A>) => {
    const lifecycle = lifecycleOf(execution);
    return lifecycle ? lifecycle.withCompactionPermit(work) : work();
  };
  // Host idle scheduling (timer wheel or Durable Object alarm) when available, otherwise the Effect clock.
  const scheduleAttempt = (
    execution: PoHeadlessExecutionContext,
    delayMs: number,
    signal: AbortSignal,
    work: Effect.Effect<void>,
  ) => {
    const lifecycle = lifecycleOf(execution);
    if (!lifecycle) {
      forkIdle(Effect.andThen(Effect.sleep(delayMs), work), { signal });
      return;
    }
    // Start the fiber inside the host's idle context, not the settled turn's request.
    const cancel = lifecycle.scheduleIdle(delayMs, () => {
      if (!signal.aborted) forkIdle(work, { signal });
    });
    signal.addEventListener('abort', cancel, { once: true });
  };
  const serial = Semaphore.makeUnsafe(1).withPermits(1);
  const mirrorSerial = Semaphore.makeUnsafe(1).withPermits(1);
  const bestEffort = (callback: () => unknown) =>
    Effect.tryPromise({ try: async () => callback(), catch: () => 'Autocompact callback failed.' }).pipe(
      Effect.catch((message) => Effect.logWarning(message, attributes())),
      Effect.asVoid,
    );
  const applied = new Set<string>();
  const invalid = new Set<string>();
  let configFailureReported = false;
  let footer: PoFooterContributionHandle | undefined;
  let navigating = false;
  let degraded = false;
  let lastNativeCompactionId: string | undefined;
  let checkpointBoundary:
    | ReturnType<NonNullable<PoHeadlessExecutionContext['session']['registerCheckpointBoundary']>>
    | undefined;
  let mirrorQueued: number | undefined;
  let historyWarnedSession: string | undefined;
  let lastNotifiedFailure: string | undefined;

  // po-plan owns the applied Plan selection. Child agents borrow restrictions, not this policy.
  const mainPlanning = () =>
    context?.caller !== 'child' &&
    context?.restrictedTools === undefined &&
    (dependencies.planSelected?.() ?? context?.selection?.state?.['mode']?.includes('plan') ?? false);
  // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
  const requestPass = () => (state.reason === 'bot_idle' ? 3 : state.pass);
  const attributes = () => ({
    'po.session.id': context?.sessionId ?? '',
    'autocompact.cycle': state.cycle,
    'autocompact.pass': requestPass(),
    ...(state.requestId ? { 'autocompact.request.id': state.requestId } : {}),
    ...(state.snapshotLeafId ? { 'autocompact.snapshot_leaf_id': state.snapshotLeafId } : {}),
    ...(state.snapshotTokens === undefined ? {} : { 'autocompact.tokens_before': state.snapshotTokens }),
  });
  const configured = (execution: PoHeadlessExecutionContext) =>
    autocompactRuntimeConfig(
      execution.repoRoot,
      (error) => {
        if (!configFailureReported) {
          configFailureReported = true;
          fork(
            bestEffort(() =>
              telemetry.recordWarning(AUTOCOMPACT_EVENT.configurationLoadFailed, error, {
                ...attributes(),
                'failure.kind': 'configuration',
              }),
            ),
          );
          // With admitted settings unreadable autocompact stands down, so the person is told rather than left to guess.
          if (dependencies.modes)
            fork(
              Effect.tryPromise({
                try: async () =>
                  execution.client.notify({
                    body: t(
                      'autocompact.notice.configurationPaused',
                      'Po autocompact is paused until its configuration is available: {error}',
                      { error: error instanceof Error ? error.message : String(error) },
                    ),
                    localization: {
                      body: {
                        key: 'autocompact.notice.configurationPaused',
                        fallback: 'Po autocompact is paused until its configuration is available: {error}',
                        vars: { error: error instanceof Error ? error.message : String(error) },
                      },
                    },
                    level: 'warning',
                  }),
                catch: (cause) => new AutocompactCallbackFailure({ cause }),
              }).pipe(
                Effect.catch((noticeError) =>
                  bestEffort(() =>
                    telemetry.recordWarning(AUTOCOMPACT_EVENT.configurationLoadFailed, noticeError.cause, {
                      ...attributes(),
                      'failure.kind': 'notice',
                    }),
                  ),
                ),
              ),
            );
        }
      },
      dependencies.modes,
    );
  const alive = (version: number) => active && !navigating && generation === version;
  const refreshStatus = (execution: PoHeadlessExecutionContext) => {
    const phase =
      state.phase === 'checkpoint_pending'
        ? 'summarizing'
        : state.phase === 'checkpoint_ready'
          ? 'applying'
          : undefined;
    footer?.update(phase ? { fullText: `Compacting p${requestPass()}`, compactText: `C${requestPass()}` } : undefined);
    execution.client.setStatus(STATUS_KEY, phase ? `Compacting pass ${requestPass()} (${phase})…` : undefined);
  };
  const enqueue = (callback: () => Promise<void>): Promise<void> => {
    const version = generation;
    if (!alive(version)) return Promise.resolve();
    return run(
      serial(
        Effect.tryPromise({
          try: async () => {
            if (alive(version)) await callback();
          },
          catch: (cause) => new AutocompactCallbackFailure({ cause }),
        }),
      ),
    ).catch((error: unknown) => {
      throw unwrapCallbackFailure(error);
    });
  };
  const persist = async (execution: PoHeadlessExecutionContext, version: number) => {
    if (!alive(version)) return;
    await execution.session.appendCustomEntry(STATE_CUSTOM_TYPE, {
      ...state,
      nativeLastCompactionId: lastNativeCompactionId,
    });
    if (alive(version)) refreshStatus(execution);
  };
  const clear = () => {
    delete state.reason;
    delete state.requestId;
    delete state.snapshotLeafId;
    delete state.snapshotTokens;
    delete state.pendingCheckpoint;
    delete state.compactionPass;
    snapshot = undefined;
    snapshotNativeCompactionId = undefined;
  };
  const fail = async (
    execution: PoHeadlessExecutionContext,
    version: number,
    error: unknown,
    malformed = false,
    kind:
      | 'empty_checkpoint'
      | 'evidence_changed'
      | 'configuration'
      | 'persistence'
      | 'validation'
      | 'unknown' = 'unknown',
    phase = 'checkpoint',
    reason = kind.toUpperCase(),
  ) => {
    if (!alive(version)) return;
    degraded = true;
    const summaryTooLarge = isSummaryInputTooLarge(error);
    const code = phase === 'summary' && error instanceof Error && 'code' in error ? error.code : undefined;
    const providerFailure = code === 'SUMMARY_PROVIDER_ERROR';
    let category: string = kind;
    const interrupted = (phase === 'summary' || phase === 'summary_slot') && revoked(error);
    if (interrupted) {
      category = 'cancelled';
      reason = 'SUMMARY_ATTEMPT_REVOKED';
    } else if (summaryTooLarge) {
      category = 'validation';
      phase = 'summary_input';
      reason = 'SUMMARY_INPUT_TOO_LARGE';
    } else if (providerFailure || code === 'SUMMARY_CONFIGURATION_ERROR' || code === 'SUMMARY_EMPTY') {
      category = providerFailure ? 'provider' : code === 'SUMMARY_EMPTY' ? 'empty_checkpoint' : 'configuration';
      reason = code;
    } else if (error instanceof TypeError && kind === 'unknown') {
      category = 'runtime';
      reason = 'TYPE_ERROR';
    } else if (phase === 'summary' && error instanceof Error) {
      if (error.message === 'Summarization failed: generation hit the token cap and the summary is incomplete') {
        category = 'validation';
        reason = 'SUMMARY_TRUNCATED';
      } else if (
        error.message === 'Incomplete intermediate checkpoint.' ||
        error.message === 'Summarization attempted to call a tool'
      ) {
        category = 'validation';
        reason = 'INVALID_SUMMARY_OUTPUT';
      } else if (error.name === 'TimeoutError' || code === 'ETIMEDOUT') {
        category = 'timeout';
        reason = 'SUMMARY_TIMEOUT';
      } else {
        category = 'summary';
        reason = 'SUMMARY_FAILED';
      }
    } else if (phase === 'summary_slot') {
      category = 'capacity';
      reason = 'SUMMARY_SLOT_FAILED';
    }
    const eventAttributes = attributes();
    const summaryAttributes = {
      'failure.kind': category,
      'failure.reason': reason,
      'failure.phase': phase,
      ...(summaryTooLarge && 'size' in error && typeof error.size === 'number' && Number.isFinite(error.size)
        ? { 'autocompact.summary.characters': error.size }
        : {}),
      ...(summaryTooLarge && 'limit' in error && typeof error.limit === 'number' && Number.isFinite(error.limit)
        ? { 'autocompact.summary.limit_characters': error.limit }
        : {}),
    };
    const attempts = interrupted ? state.invalidAttempts : summaryTooLarge ? 1 : state.invalidAttempts + 1;
    const pass = requestPass();
    const failedLeaf = state.snapshotLeafId;
    state.invalidAttempts = summaryTooLarge ? 0 : attempts;
    if (state.invalidAttempts >= MAX_INVALID_CHECKPOINT_ATTEMPTS) {
      state.checkpointQueue = state.checkpointQueue.filter((item) => item !== pass);
      state.exhaustedPasses.push(pass);
      state.invalidAttempts = 0;
    }
    state.phase = 'waiting';
    clear();
    state.lastAttemptLeafId = failedLeaf;
    const errors = [error];
    try {
      await persist(execution, version);
    } catch (persistError) {
      errors.push(persistError);
    }
    if (!alive(version)) return;
    // Reporting is best effort: neither sink may prevent recovery or the native-compaction fallback.
    const providerUnavailable =
      providerFailure && error instanceof Error && 'unavailable' in error && error.unavailable === true;
    const noticeKey = providerUnavailable
      ? 'autocompact.notice.providerUnavailable'
      : 'autocompact.notice.shortenFailed';
    const shouldNotify = !interrupted && lastNotifiedFailure !== noticeKey;
    if (shouldNotify) lastNotifiedFailure = noticeKey;
    await run(
      Effect.all(
        [
          ...(shouldNotify
            ? [
                bestEffort(() =>
                  execution.client.notify({
                    body: providerUnavailable
                      ? t(
                          'autocompact.notice.providerUnavailable',
                          "Couldn't shorten the conversation: the model provider was unavailable.",
                        )
                      : t('autocompact.notice.shortenFailed', "Couldn't shorten the conversation."),
                    localization: providerUnavailable
                      ? {
                          body: {
                            key: 'autocompact.notice.providerUnavailable',
                            fallback: "Couldn't shorten the conversation: the model provider was unavailable.",
                          },
                        }
                      : {
                          body: {
                            key: 'autocompact.notice.shortenFailed',
                            fallback: "Couldn't shorten the conversation.",
                          },
                        },
                    level: 'error',
                  }),
                ),
              ]
            : []),
          ...errors.map((_, index) =>
            bestEffort(() =>
              telemetry.recordError(
                malformed ? AUTOCOMPACT_EVENT.checkpointInvalid : AUTOCOMPACT_EVENT.checkpointFailed,
                new Error(index === 0 ? reason : 'PERSISTENCE'),
                {
                  ...eventAttributes,
                  ...(index === 0
                    ? summaryAttributes
                    : {
                        'failure.kind': 'persistence',
                        'failure.reason': 'PERSISTENCE',
                        'failure.phase': 'persistence',
                      }),
                  'autocompact.checkpoint.attempts': attempts,
                  'autocompact.checkpoint.exhausted': attempts >= MAX_INVALID_CHECKPOINT_ATTEMPTS,
                },
              ),
            ),
          ),
        ],
        { concurrency: 3, discard: true },
      ),
    );
  };
  // Stream history newest first, keeping only matching entries (oldest first), so large custom journals never pile up.
  const matching = async (
    execution: PoHeadlessExecutionContext,
    keep: (entry: CompactionPolicyEntry) => boolean,
    stopAt?: string,
  ) => {
    const version = generation;
    const entries: CompactionPolicyEntry[] = [];
    for await (const record of execution.session.entriesNewestFirst()) {
      const entry = record as unknown as CompactionPolicyEntry;
      if (!alive(version) || entry.id === stopAt) break;
      if (keep(entry)) entries.push(entry);
    }
    return entries.reverse();
  };
  // Snapshot metadata can precede the context boundary: read only the newest plan and, when asked, checkpoint artifact.
  const policyEntries = async (execution: PoHeadlessExecutionContext, checkpoint?: CompactionPolicyEntry) => {
    const entries = [
      ...(await execution.session.entries({
        type: 'custom',
        customType: PLAN_DOCUMENT_ENTRY,
        limit: 1,
      })),
    ] as unknown as CompactionPolicyEntry[];
    if (checkpoint) entries.push(checkpoint);
    return entries;
  };
  // Keep only text-bearing candidate records and edit metadata, never whole tool journals.
  const evidenceRecord = (entry: CompactionPolicyEntry) =>
    ('edits' in entry && Array.isArray(entry.edits)) ||
    (entry.type === 'custom' && entry.customType === ANCHOR_CUSTOM_TYPE) ||
    (entry.type === 'message' &&
      (entry.message.role === 'user' || entry.message.role === 'assistant' || 'humanAuthor' in entry));
  const contextBranch = async (execution: PoHeadlessExecutionContext, collectEvidence = false) => {
    const version = generation;
    let checkpoint: CompactionPolicyEntry | undefined;
    const entries: CompactionPolicyEntry[] = [];
    const evidence: CompactionPolicyEntry[] = [];
    let boundary = false;
    let foundLeaf = false;
    for await (const record of execution.session.entriesNewestFirst()) {
      const entry = record as unknown as CompactionPolicyEntry;
      if (!alive(version)) break;
      if (collectEvidence && evidenceRecord(entry)) evidence.push(entry);
      if (boundary) continue;
      // Both context boundaries are checkpoint artifacts. Never reopen the cursor to find one.
      checkpoint ??= latestCheckpointArtifactEntry([entry]);
      const isLeaf = leaf([entry]) !== 'root';
      // Custom journals do not contribute model context. Keep only the newest leaf identity.
      if (entry.type !== 'custom' || (!foundLeaf && isLeaf)) entries.push(entry);
      if (isLeaf) foundLeaf = true;
      boundary = entry.type === 'compaction' || customMessage(entry)?.customType === CONTEXT_MESSAGE_TYPE;
      if (boundary && !collectEvidence) break;
    }
    return { entries: entries.reverse(), checkpoint, evidence: evidence.reverse() };
  };
  // A durable entry identifies its immutable prefix. Keep only one classification,
  // never retained messages, anchor evidence, usage or earlier hook output.
  let prefix: { version: number; conversation?: string; tip: string; native: boolean } | undefined;
  const contextBoundary = async ({ session }: PoHeadlessExecutionContext, version: number) => {
    const conversation = session.conversationId;
    const cached = prefix;
    let tip: string | undefined;
    let leafId: string | undefined;
    let marker: CompactionPolicyEntry | undefined;
    let native = false;
    let visited = 0;
    let reused = false;
    for await (const record of session.entriesNewestFirst()) {
      if (!alive(version)) break;
      const entry = record as unknown as CompactionPolicyEntry;
      if (++visited === 1) tip = entry.id;
      if (!leafId && leaf([entry]) !== 'root') leafId = entry.id;
      if (entry.type === 'compaction') {
        native = true;
        break;
      }
      if (customMessage(entry)?.customType === CONTEXT_MESSAGE_TYPE) {
        marker = entry;
        break;
      }
      if (cached?.version === version && cached.conversation === conversation && cached.tip === entry.id) {
        native = cached.native;
        reused = true;
        break;
      }
    }
    // Always read markers afresh and validate against this event's messages.
    if (alive(version) && session.conversationId === conversation)
      prefix = !marker && tip && tip.length <= 256 ? { version, conversation, tip, native } : undefined;
    return { marker, native, leafId, visited, reused };
  };
  const anchorProjection = (
    evidence: CompactionPolicyEntry[],
    usage: { contextWindow: number; tokens: number | null } | undefined,
    visible?: readonly AutocompactMessage[],
  ) => {
    const window = usage?.contextWindow ?? 0;
    const anchors = resolveAnchors(evidence).filter(
      (anchor) =>
        !visible?.some((message) => {
          if (!('content' in message) || (message.role !== anchor.role && message.role !== 'custom')) return false;
          const text =
            typeof message.content === 'string'
              ? message.content
              : message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n');
          return text.includes(anchor.text);
        }),
    );
    // After a native cut the provider has no usage yet. Bound the new visible window conservatively.
    const visibleSize = visible && anchors.length ? jsonBytes(visible) : 0;
    const occupied = Math.max(usage?.tokens ?? 0, visibleSize);
    return projectAnchors(
      anchors,
      window,
      Math.max(0, window - occupied - DEFAULT_COMPACTION_POLICY.reserveTokens - 64),
    );
  };
  const activeNativeCompaction = (entries: CompactionPolicyEntry[]) =>
    entries[0]?.type === 'compaction' ? entries[0] : undefined;
  const nativeCompactionAfterSnapshot = async (execution: PoHeadlessExecutionContext, snapshotLeafId: string) => {
    let latest: Extract<CompactionPolicyEntry, { type: 'compaction' }> | undefined;
    for await (const record of execution.session.entriesNewestFirst()) {
      const item = record as unknown as CompactionPolicyEntry;
      if (item.id === snapshotLeafId) return latest;
      if (latest) continue;
      if (customMessage(item)?.customType === CONTEXT_MESSAGE_TYPE) break;
      if (item.type === 'compaction') latest = item;
    }
    return undefined;
  };
  const canonical = async (execution: PoHeadlessExecutionContext, entries: CompactionPolicyEntry[]) => {
    if (!execution.session.contextMessages) throw new Error('Canonical context is unavailable for autocompact.');
    return projectContextMessages(
      (await execution.session.contextMessages()) as unknown as AutocompactMessage[],
      entries,
    ).messages;
  };
  // History is a convenience copy: its failure is reported once per session and never touches compaction state.
  // Never await this inside a queued job; it queues behind the job that schedules it.
  const scheduleMirror = (execution: PoHeadlessExecutionContext) => {
    if (!active || mirrorQueued === generation) return;
    mirrorQueued = generation;
    const version = generation;
    fork(
      mirrorSerial(
        bestEffort(async () => {
          if (mirrorQueued === version) mirrorQueued = undefined;
          if (!alive(version)) return;
          try {
            const history = await matching(execution, isHistoryEntry);
            if (!alive(version)) return;
            await mirrorCompactionHistory(
              path,
              artifactRoot(path, execution.sessionId, execution.environment, execution.configHomeDirectory),
              history,
              dependencies.fs,
            );
          } catch (error) {
            const warn = historyWarnedSession !== execution.sessionId;
            historyWarnedSession = execution.sessionId;
            await run(
              Effect.all(
                [
                  bestEffort(() => telemetry.recordWarning(AUTOCOMPACT_EVENT.historyWriteFailed, error, attributes())),
                  ...(warn
                    ? [
                        bestEffort(() =>
                          execution.client.notify({
                            body: t(
                              'autocompact.notice.historyFailed',
                              'Po autocompact could not save compaction history: {error}',
                              { error: error instanceof Error ? error.message : String(error) },
                            ),
                            localization: {
                              body: {
                                key: 'autocompact.notice.historyFailed',
                                fallback: 'Po autocompact could not save compaction history: {error}',
                                vars: { error: error instanceof Error ? error.message : String(error) },
                              },
                            },
                            level: 'warning',
                          }),
                        ),
                      ]
                    : []),
                ],
                { concurrency: 2, discard: true },
              ),
            );
          }
        }),
      ),
    );
  };
  const contributionSnapshot = async (execution: PoHeadlessExecutionContext) => {
    const result = readContextContributionsSnapshot(contributions);
    for (const error of result.errors) {
      await execution.client.notify({
        body: t(
          'autocompact.notice.contributionDegraded',
          'Po autocompact context contribution degraded ({source}/{id}): {error}',
          { source: error.source, id: error.id, error: error.message },
        ),
        localization: {
          body: {
            key: 'autocompact.notice.contributionDegraded',
            fallback: 'Po autocompact context contribution degraded ({source}/{id}): {error}',
            vars: { source: error.source, id: error.id, error: error.message },
          },
        },
        level: 'warning',
      });
      await telemetry.recordWarning(AUTOCOMPACT_EVENT.contextContributionDegraded, new Error(error.message), {
        ...attributes(),
        'autocompact.context_contribution.source': error.source,
        'autocompact.context_contribution.id': error.id,
        'autocompact.context_contribution.order': error.order,
      });
    }
    return result;
  };
  const runtimeState = async (
    execution: PoHeadlessExecutionContext,
    entries: CompactionPolicyEntry[],
    version: number,
    appendMessage: PoHeadlessExecutionContext['session']['appendMessage'] = checkpointBoundary?.appendMessage.bind(
      checkpointBoundary,
    ),
    beforeEntryId?: string,
  ) => {
    const snapshot = runtimeStateSnapshot(entries, await contributionSnapshot(execution));
    const taggedHistory = await loadTaggedHistoryDigest(execution, beforeEntryId, telemetry);
    const saved = taggedHistory ? { ...snapshot, taggedHistory } : snapshot;
    if (!alive(version)) return;
    await appendMessage?.({
      type: RUNTIME_STATE_MESSAGE_TYPE,
      text: formatRuntimeState(saved),
      display: false,
      details: { version: 2, ...saved },
    });
    return {
      'autocompact.runtime.plan_present': Boolean(saved.planPath),
      'autocompact.runtime.contribution_count': saved.contributions.length,
      'autocompact.runtime.contribution_error_count': saved.contributionErrors.length,
      'autocompact.runtime.tagged_history': Boolean(taggedHistory),
    };
  };
  const antigravity = (model: PoHeadlessExecutionContext['model']) =>
    model?.provider === 'antigravity-bridge' || model?.api === 'antigravity-bridge';
  // The session model is only a fallback when it can actually serve the request, never a blind guess.
  const summaryReference = (
    execution: PoHeadlessExecutionContext,
    configuration: ReturnType<typeof configured>,
    allowSession = true,
  ) => {
    const choice = parseModelChoice(configuration.agent?.model);
    const tier: ModelChoiceTier = choice?.kind === 'tier' ? choice.tier : 'fast';
    const ownReference = choice?.kind === 'custom' ? parseModelReference(choice.model) : undefined;
    const candidate =
      ownReference &&
      !(
        antigravity(execution.model) &&
        (ownReference.provider === 'antigravity-bridge' ||
          antigravity(execution.getModel?.(ownReference.provider, ownReference.modelId)))
      )
        ? `${ownReference.provider}/${ownReference.modelId}`
        : undefined;
    const sessionReference =
      allowSession && execution.model && !antigravity(execution.model)
        ? `${execution.model.provider}/${execution.model.id}`
        : undefined;
    const reference = [candidate, sessionReference].find(
      (item): item is string => !!item && execution.textCompletion!.available(item),
    );
    const fallbackReference =
      reference === candidate &&
      sessionReference &&
      sessionReference !== candidate &&
      execution.textCompletion!.available(sessionReference)
        ? sessionReference
        : undefined;
    return { ownReference, candidate, reference, fallbackReference, tier };
  };
  // Host tier (and higher), never Antigravity, only models this session can call now.
  const tierReferences = async (execution: PoHeadlessExecutionContext, tier: ModelChoiceTier = 'fast') => {
    const service = scope?.resolve(PO_MODEL_TIERS_CONTRACT);
    if (!service || !execution.textCompletion) return [];
    try {
      const { choices } = await service.resolve({
        consumer: 'po-autocompact',
        tier,
        session: 'never',
        accept: (model) => {
          const slash = model.indexOf('/');
          return (
            !model.startsWith('antigravity-bridge/') &&
            !antigravity(execution.getModel?.(model.slice(0, slash), model.slice(slash + 1))) &&
            execution.textCompletion!.available(model)
          );
        },
      });
      return choices.map((choice) => ({ reference: choice.model, thinking: choice.thinking, source: choice.source }));
    } catch {
      return [];
    }
  };
  const summaryModel = async (
    execution: PoHeadlessExecutionContext,
    configuration: ReturnType<typeof configured>,
    allowSession = true,
  ) => {
    const selection = summaryReference(execution, configuration, allowSession);
    const { ownReference, candidate, fallbackReference } = selection;
    const tiers = (await tierReferences(execution, selection.tier)).filter(
      (entry) => entry.reference !== candidate && entry.reference !== fallbackReference,
    );
    // Own model first, then the requested tier and higher, then the session model.
    const ownAvailable = selection.reference === candidate && candidate !== undefined;
    const reference = ownAvailable ? selection.reference : (tiers[0]?.reference ?? selection.reference);
    const fromTier = !ownAvailable && tiers[0] !== undefined;
    const thinking = fromTier
      ? (configuration.agent?.thinking ?? tiers[0]!.thinking)
      : (configuration.agent?.thinking ??
        (reference === candidate ? ownReference?.thinking : undefined) ??
        (allowSession ? (await execution.session.readModelSettings?.())?.thinkingLevel : undefined));
    const tierFallbacks = (fromTier ? tiers.slice(1) : tiers).map((entry) => ({
      reference: entry.reference,
      thinking: configuration.agent?.thinking ?? entry.thinking,
    }));
    return {
      reference,
      thinking,
      tierFallbacks,
      fallbackReference: fromTier ? (selection.reference ?? fallbackReference) : fallbackReference,
      fallbackThinking: async () =>
        configuration.agent?.thinking ?? (await execution.session.readModelSettings?.())?.thinkingLevel,
    };
  };
  const summarizeWithFallback = async (
    execution: PoHeadlessExecutionContext,
    selected: Awaited<ReturnType<typeof summaryModel>>,
    input: Parameters<NonNullable<NonNullable<PoHeadlessExecutionContext['textCompletion']>['summarize']>>[1],
    onFallback?: (reference: string, thinking: typeof selected.thinking) => void,
  ): Promise<{ text: string; reference: string }> => {
    const tiers = scope?.resolve(PO_MODEL_TIERS_CONTRACT);
    const cooling = (model: string) => {
      const entries = tiers?.health().entries ?? [];
      return entries.some(
        (entry) =>
          entry.until > Date.now() &&
          (entry.key === model || (entry.scope === 'provider' && model.startsWith(`${entry.key}/`))),
      );
    };
    const steps: { reference: string; thinking: () => Promise<typeof selected.thinking> | typeof selected.thinking }[] =
      [
        { reference: selected.reference!, thinking: () => selected.thinking },
        ...(selected.tierFallbacks ?? []).map((entry) => ({
          reference: entry.reference,
          thinking: () => entry.thinking as typeof selected.thinking,
        })),
        ...(selected.fallbackReference && selected.fallbackReference !== selected.reference
          ? [{ reference: selected.fallbackReference, thinking: selected.fallbackThinking }]
          : []),
      ];
    let lastError: unknown;
    for (const [index, step] of steps.entries()) {
      // A model another session just found out of credit is skipped, unless it is the last hope.
      if (index > 0 && index < steps.length - 1 && cooling(step.reference)) continue;
      const thinking = await step.thinking();
      if (index > 0) onFallback?.(step.reference, thinking);
      try {
        const text = await execution.textCompletion!.summarize!(step.reference, {
          ...input,
          ...(thinking ? { thinkingLevel: thinking } : {}),
        });
        tiers?.report(step.reference, { ok: true });
        return { text, reference: step.reference };
      } catch (error) {
        if (input.signal?.aborted || revoked(error) || isSummaryInputTooLarge(error))
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        tiers?.report(step.reference, { error: error instanceof Error ? error.message : String(error) });
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError), { cause: lastError });
  };
  // The child gets only the cut prefix, not a fork of the overflowing conversation.
  const childSummary = async (
    execution: PoHeadlessExecutionContext,
    messages: readonly AutocompactMessage[],
    input: { protocol: string; steering: string; previousSummary?: string; userFocus?: string },
  ) => {
    const agent = dependencies.modes?.()?.planning?.subagents;
    const agentChoice = parseModelChoice(agent?.model);
    const configuredModel = agentChoice?.kind === 'custom' ? parseModelReference(agentChoice.model) : undefined;
    const children = scope?.resolve(PO_CHILD_SESSION_CONTRACT);
    // Without a custom planning subagent model, the requested tier (or fast and higher) runs the child instead of failing.
    const tierChoice = configuredModel
      ? undefined
      : (await tierReferences(execution, agentChoice?.kind === 'tier' ? agentChoice.tier : 'fast'))[0];
    const parsed =
      configuredModel ||
      (tierChoice
        ? parseModelReference(
            tierChoice.thinking ? `${tierChoice.reference}:${tierChoice.thinking}` : tierChoice.reference,
          )
        : undefined);
    if (
      !children ||
      !parsed ||
      parsed.provider === 'antigravity-bridge' ||
      antigravity(execution.getModel?.(parsed.provider, parsed.modelId))
    )
      throw new Error('Configure a non-Antigravity autocompact or planning subagent model.');
    const reference = `${parsed.provider}/${parsed.modelId}`;
    if (execution.textCompletion && !execution.textCompletion.available(reference))
      throw new Error('Planning subagent model unavailable.');
    const timeout = AbortSignal.timeout(120_000);
    const signal = execution.signal ? AbortSignal.any([execution.signal, timeout]) : timeout;
    const transcript = messages.map((message) => {
      const content = 'content' in message ? message.content : 'summary' in message ? message.summary : '';
      const text = Array.isArray(content)
        ? content
            .map((part) =>
              part.type === 'text'
                ? part.text
                : part.type === 'toolCall'
                  ? `${part.name} ${JSON.stringify(part.arguments)}`
                  : '',
            )
            .join('\n')
        : content;
      return [message.role, message.role === 'toolResult' ? text.slice(0, 10000) : text];
    });
    const childPrompt = await composeModelPrompt(AUTOCOMPACT_CHILD_PROMPT, {});
    const child = await children.start(
      {
        runId: crypto.randomUUID(),
        parentSessionId: execution.sessionId,
        scope: { rootSessionId: execution.sessionId, scopeKey: 'autocompact' },
        source: { kind: 'fresh' },
        agent: 'autocompact',
        model: reference,
        thinking: agent?.thinking ?? parsed.thinking,
        cwd: execution.repoRoot,
        environment: {},
        tools: [],
        capabilityCeiling: { allowedTools: [], allowMcpTools: false, denyExtensions: true },
        systemPromptMode: 'replace',
        systemPrompt: `${childPrompt.text}\n\n${input.protocol}`,
        task: JSON.stringify({
          previousSummary: input.previousSummary,
          steering: input.steering,
          userFocus: input.userFocus,
          transcript,
        }),
      },
      signal,
    );
    try {
      const text = await run(
        Effect.callback<string, unknown>((resume) => {
          if (signal.aborted) {
            resume(Effect.fail(signal.reason));
            return;
          }
          const stop = () =>
            resume(Effect.fail(new Cause.UnknownError(signal.reason, 'Compaction subagent cancelled.')));
          signal.addEventListener('abort', stop, { once: true });
          const unsubscribe = child.subscribe((event) => {
            if (event.state === 'completed') resume(Effect.succeed(event.message ?? ''));
            if (event.state === 'failed' || event.state === 'stopped')
              resume(Effect.fail(new Cause.UnknownError(event.state, event.message ?? 'Compaction subagent failed.')));
          });
          return Effect.sync(() => {
            signal.removeEventListener('abort', stop);
            unsubscribe();
          });
        }),
      );
      return { text, reference };
    } finally {
      if (signal.aborted) await child.stop('Compaction cancelled');
      await child.dispose();
      await children.markReported?.(child.runId);
    }
  };
  // Never route from proposed settings or planning defaults. Capture before reading history.
  const switchPrefix = '[po-settings-switch]';
  const switchModel = async (execution: PoHeadlessExecutionContext) => {
    const mode = dependencies.modes?.()?.autocompact;
    const settings = await execution.session.readModelSettings?.();
    const outgoing = settings?.model ?? execution.model;
    const completion = execution.textCompletion;
    if (!completion?.summarize) throw new Error('Switch summary model unavailable.');
    const choice = parseModelChoice(mode?.model);
    const override = choice?.kind === 'custom' ? parseModelReference(choice.model) : undefined;
    const current = outgoing && outgoing.provider + '/' + outgoing.id;
    const sessionThinking = settings?.thinkingLevel;
    const candidates = new Map<string, typeof sessionThinking>();
    const add = (reference: string, thinking?: typeof sessionThinking) => {
      if (!candidates.has(reference) && completion.available(reference))
        candidates.set(reference, mode?.thinking ?? thinking ?? sessionThinking);
    };
    if (override) add(override.provider + '/' + override.modelId, override.thinking);
    // The resolver also returns higher tiers. Switches only use the selected tier and Fast.
    const requested = choice?.kind === 'tier' ? choice.tier : 'fast';
    for (const tier of new Set<ModelChoiceTier>([requested, 'fast'])) {
      for (const entry of await tierReferences(execution, tier)) {
        if (entry.source.kind === 'tier' && entry.source.tier === tier && entry.reference !== current)
          add(entry.reference, entry.thinking);
      }
    }
    const cheap = outgoing && completion.economicalSummaryModel?.(outgoing.provider, outgoing.id);
    if (cheap) add(cheap);
    if (current) add(current);
    if (!candidates.size) throw new Error('Switch summary model unavailable.');
    return [...candidates];
  };
  // Use the harness cut, excluding the retained turn from both summary paths.
  const compactPrefix = async (
    event: { reason?: unknown; instructions?: unknown; preparation?: unknown },
    execution: PoHeadlessExecutionContext,
  ) => {
    const version = generation;
    const switchInstructions =
      event.reason === 'manual' && typeof event.instructions === 'string' && event.instructions.startsWith(switchPrefix)
        ? event.instructions
        : undefined;
    const independent = antigravity(execution.model);
    const overflow = independent && event.reason === 'overflow';
    const configuration = switchInstructions ? undefined : configured(execution);
    if (configuration && !configuration.enabled) return overflow ? { cancel: true as const } : undefined;
    if (!switchInstructions && !independent && !execution.textCompletion?.summarize) return;
    execution.signal?.throwIfAborted();
    try {
      const captured = switchInstructions ? await switchModel(execution) : undefined;
      if (overflow || switchInstructions) {
        // A late idle checkpoint must not publish a second continuation while the generation or a settings switch owns recovery.
        await enqueue(async () => {
          if (state.phase !== 'checkpoint_pending' && state.phase !== 'checkpoint_ready') return;
          await clearCheckpoint();
          state.lastAttemptLeafId = state.snapshotLeafId;
          state.phase = 'waiting';
          clear();
          await persist(execution, version);
        });
        if (!alive(version)) {
          if (switchInstructions) throw new Error('Switch summary was superseded.');
          return { cancel: true as const };
        }
        execution.signal?.throwIfAborted();
      }
      const preparation =
        typeof event.preparation === 'object' && event.preparation !== null
          ? (event.preparation as { messagesToSummarize?: unknown; toolRecovery?: unknown; firstKeptEntryId?: unknown })
          : undefined;
      const toolRecovery = overflow && preparation?.toolRecovery === true;
      const selectedPrefix = preparation?.messagesToSummarize;
      if (selectedPrefix !== undefined && !Array.isArray(selectedPrefix))
        throw new TypeError('Compaction preparation messagesToSummarize must be an array.');
      const selectedMessages = selectedPrefix?.filter((message) => message?.role !== 'system') as
        | AutocompactMessage[]
        | undefined;
      if (toolRecovery && !selectedMessages?.length) return { cancel: true as const };
      const {
        entries,
        checkpoint,
        evidence: branchEvidence,
      } = await contextBranch(execution, event.reason !== 'overflow');
      // Keep corrections and anchors from the retained turn out of a prefix summary. Later edits still redact earlier text.
      const firstKept = Number(preparation?.firstKeptEntryId);
      const evidence =
        selectedMessages && Number.isSafeInteger(firstKept)
          ? branchEvidence.filter((entry) => entry.type !== 'message' || Number(entry.id.split(':')[0]) < firstKept)
          : branchEvidence;
      if (!alive(version)) {
        if (switchInstructions) throw new Error('Switch summary was superseded.');
        return { cancel: true as const };
      }
      const pinned = await policyEntries(execution, state.pass > 1 ? checkpoint : undefined);
      // Completed exchanges are not a history prefix. Never fold an unrelated checkpoint into them.
      const messages = selectedMessages
        ? toolRecovery
          ? selectedMessages
          : projectContextMessages(selectedMessages, entries).messages
        : await canonical(execution, entries);
      if (selectedMessages && !messages.length) {
        if (switchInstructions) throw new Error('Switch summary has no messages.');
        return { cancel: true as const };
      }
      const staged = !toolRecovery && state.pass > 1;
      const lineage = promptLineage(evidence);
      const prior = staged ? checkpointSummaryFromEntry(latestCheckpointArtifactEntry(pinned)) : undefined;
      const previous = prior && !protocolLeak(prior, lineage) ? prior : undefined;
      const delta = previous && previousSnapshot ? tailAfter(previousSnapshot, messages) : undefined;
      execution.signal?.throwIfAborted();
      const usage = await execution.session.contextUsage?.();
      // Results before the harness cut leave context; name them so the agent recovers instead of re-exploring.
      const digestBeforeId =
        selectedMessages && Number.isSafeInteger(firstKept) && firstKept > 1 ? String(firstKept - 1) : undefined;
      const taggedHistory = toolRecovery ? '' : await loadTaggedHistoryDigest(execution, digestBeforeId, telemetry);
      const steering =
        switchInstructions ??
        (toolRecovery
          ? undefined
          : steeringEnvelope({
              plan: latestPlanSnapshot(pinned),
              contextContributions: await contributionSnapshot(execution),
              readFiles: state.readFiles,
              modifiedFiles: state.modifiedFiles,
              ...(taggedHistory ? { taggedHistory } : {}),
            }));
      const checkpointPrompt = await composeModelPrompt(AUTOCOMPACT_CHECKPOINT_PROMPT, {
        pass: 3,
        toolRecovery,
      });
      const input = {
        messages: (delta ?? messages) as unknown as Record<string, unknown>[],
        protocol: checkpointPrompt.text,
        steering: [
          steering,
          ...(event.reason === 'overflow'
            ? []
            : [
                lineage.block ||
                  (prior && !previous ? 'Unresolved: previous checkpoint intent lacks genuine user evidence.' : ''),
                anchorProjection(evidence, usage).block,
              ]),
        ]
          .filter(Boolean)
          .join('\n'),
        ...(!switchInstructions &&
        event.reason === 'manual' &&
        typeof event.instructions === 'string' &&
        event.instructions.trim()
          ? { userFocus: event.instructions }
          : {}),
        ...(previous ? { previousSummary: previous } : {}),
        ...(execution.signal ? { signal: execution.signal } : {}),
      };
      if (!alive(version)) {
        if (switchInstructions) throw new Error('Switch summary was superseded.');
        return { cancel: true as const };
      }
      let summarized;
      if (captured) {
        let index = 0;
        let [reference, thinking] = captured[index]!;
        let retried = false;
        for (;;) {
          execution.signal?.throwIfAborted();
          if (!alive(version)) throw new Error('Switch summary was superseded.');
          try {
            const text = await execution.textCompletion!.summarize!(reference, {
              ...input,
              ...(thinking ? { thinkingLevel: thinking } : {}),
            });
            const checkpoint = parseCheckpointDecision(text).summary;
            if (!isStructuredCheckpoint(checkpoint) || protocolLeak(checkpoint, lineage))
              throw new Error('Switch summary failed validation.');
            summarized = { text, reference };
            break;
          } catch (error) {
            if (
              execution.signal?.aborted ||
              isSummaryInputTooLarge(error) ||
              (error instanceof Error && error.name === 'AbortError')
            )
              throw error;
            if (index + 1 < captured.length) {
              [reference, thinking] = captured[++index]!;
              continue;
            }
            if (retried || !(error instanceof Error && 'code' in error && error.code === 'SUMMARY_PROVIDER_ERROR'))
              throw error;
            retried = true;
          }
        }
      } else {
        try {
          const selected =
            configuration && execution.textCompletion?.summarize && (await summaryModel(execution, configuration));
          if (!selected?.reference) throw new Error('No configured summary model is available.');
          summarized = await summarizeWithFallback(execution, selected, input);
          if (!isStructuredCheckpoint(parseCheckpointDecision(summarized.text).summary))
            throw new Error('Summarization returned an incomplete checkpoint.');
        } catch (error) {
          if (!independent || execution.signal?.aborted || isSummaryInputTooLarge(error)) throw error;
          summarized = await childSummary(execution, delta ?? messages, input);
        }
      }
      const { summary } = parseCheckpointDecision(summarized.text);
      execution.signal?.throwIfAborted();
      if (!isStructuredCheckpoint(summary)) throw new Error('Summarization returned an incomplete checkpoint.');
      if (!alive(version) || protocolLeak(summary, lineage)) {
        if (switchInstructions) throw new Error('Switch summary failed validation.');
        return { cancel: true as const };
      }
      const files = mergeFileDetails(state, fileOperationsFromMessages(messages));
      return {
        compaction: {
          summary: taggedHistory
            ? withCanonicalFileSections(summary, files) + '\n\n' + taggedHistory
            : withCanonicalFileSections(summary, files),
          tokensBefore: usage?.tokens ?? 0,
          retainedTail: [],
          details: files,
          source: 'po_autocompact' as const,
          model: summarized.reference,
        },
      };
    } catch (error) {
      if (execution.signal?.aborted) throw error instanceof Error ? error : new Error(String(error), { cause: error });
      // Let the coordinator or overflow owner report failure without provider prompt excerpts.
      if (switchInstructions) {
        await telemetry.recordError(AUTOCOMPACT_EVENT.switchFailed, error);
        return { cancel: true as const };
      }
      if (overflow) return { cancel: true as const };
      if (independent) {
        await execution.client.notify({
          level: 'error',
          body: t('autocompact.notice.shortenFailed', "Couldn't shorten the conversation."),
        });
        return { cancel: true as const };
      }
      // The host falls back to native compaction, whose own failure would hide this reason.
      await execution.client.notify({
        body: t('autocompact.notice.manualFailed', 'Po autocompact manual compaction failed: {error}', {
          error: error instanceof Error ? error.message : String(error),
        }),
        localization: {
          body: {
            key: 'autocompact.notice.manualFailed',
            fallback: 'Po autocompact manual compaction failed: {error}',
            vars: { error: error instanceof Error ? error.message : String(error) },
          },
        },
        level: 'error',
      });
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
  };
  const resetCycle = () => {
    cancelIdleTimer();
    state.phase = 'waiting';
    state.checkpointQueue = [];
    state.exhaustedPasses = [];
    state.invalidAttempts = 0;
    state.baselinePending = true;
    state.cycle += 1;
    state.pass = 1;
    delete state.lastAttemptLeafId;
    delete state.latestCheckpointSnapshotLeafId;
    clear();
    previousSnapshot = undefined;
    rejectedSummary = undefined;
    lastNotifiedFailure = undefined;
    resetContextFillReminder();
  };
  const reconcileNativeCompaction = async (
    execution: PoHeadlessExecutionContext,
    compacted: Extract<CompactionPolicyEntry, { type: 'compaction' }>,
    version: number,
    event?: Readonly<Record<string, unknown>>,
  ) => {
    const previousState = structuredClone(state);
    const previousCompactionId = lastNativeCompactionId;
    const files = mergeFileDetails(
      state,
      undefined,
      fileDetailsFromUnknown(event?.details ?? ('details' in compacted ? compacted.details : undefined)),
    );
    await execution.session.setLabel?.(compacted.id, `autocompact:c${state.cycle}:external`);
    if (!alive(version)) return;
    const plan = (await execution.session.entries({
      type: 'custom',
      customType: PLAN_DOCUMENT_ENTRY,
      limit: 1,
    })) as unknown as CompactionPolicyEntry[];
    const runtimeAttributes = await runtimeState(execution, plan, version);
    if (!alive(version)) return;
    const nativeAttributes = attributes();
    state.readFiles = files.readFiles;
    state.modifiedFiles = files.modifiedFiles;
    resetCycle();
    lastNativeCompactionId = compacted.id;
    try {
      await persist(execution, version);
    } catch (error) {
      state = previousState;
      lastNativeCompactionId = previousCompactionId;
      throw error instanceof Error ? error : new Error(String(error), { cause: error });
    }
    scheduleMirror(execution);
    if (!event || !alive(version)) return;
    const metadataUnknown = 'metadataUnknown' in compacted && compacted.metadataUnknown === true;
    const fromExtension: boolean | 'unknown' =
      typeof event.fromHook === 'boolean'
        ? event.fromHook
        : metadataUnknown
          ? 'unknown'
          : 'fromHook' in compacted && compacted.fromHook === true;
    const summarySource =
      typeof event.summarySource === 'string'
        ? event.summarySource
        : metadataUnknown
          ? 'unknown'
          : 'fromHook' in compacted && compacted.fromHook === true
            ? 'pi_extension'
            : 'native_fallback';
    const tokensBefore: number | 'unknown' =
      typeof event.tokensBefore === 'number' && Number.isFinite(event.tokensBefore)
        ? event.tokensBefore
        : !metadataUnknown && typeof compacted.tokensBefore === 'number' && Number.isFinite(compacted.tokensBefore)
          ? compacted.tokensBefore
          : 'unknown';
    await telemetry.recordEvent(AUTOCOMPACT_EVENT.nativeCompactionCompleted, {
      ...nativeAttributes,
      'autocompact.native.reason': typeof event.reason === 'string' ? event.reason : 'unknown',
      'autocompact.native.summary_source': summarySource,
      'autocompact.native.from_extension': fromExtension,
      'autocompact.tokens_before': tokensBefore,
      ...(typeof event.summaryModel === 'string' && event.summaryModel
        ? { 'autocompact.summary_model': event.summaryModel }
        : {}),
      ...runtimeAttributes,
    });
  };
  const reconcileSupersedingNativeCompaction = async (
    execution: PoHeadlessExecutionContext,
    compacted: Extract<CompactionPolicyEntry, { type: 'compaction' }>,
    event?: Readonly<Record<string, unknown>>,
  ) => {
    const nextVersion = ++generation;
    await clearCheckpoint();
    await reconcileNativeCompaction(execution, compacted, nextVersion, event);
  };
  const recheckQueue = (window: number | undefined) =>
    mainPlanning() || state.queuePlanning || (state.queueWindow !== undefined && state.queueWindow !== window);
  const thresholdsFor = (execution: PoHeadlessExecutionContext, window: number) => {
    const configuration = configured(execution);
    return effectiveThresholds(
      window,
      state.baselineTokens,
      configuration.ratios,
      resolveModelTokenOverrides(execution.model, configuration.overrides),
      mainPlanning(),
    );
  };
  const applyReady = async (
    execution: PoHeadlessExecutionContext,
    version: number,
    appendMessage: NonNullable<typeof checkpointBoundary>['appendMessage'],
  ): Promise<boolean> => {
    if (state.phase !== 'checkpoint_ready' || !state.pendingCheckpoint || !state.requestId || !state.snapshotLeafId)
      return false;
    const decision = parseCheckpointDecision(state.pendingCheckpoint);
    if (!isStructuredCheckpoint(decision.summary) || (requestPass() === 2 && decision.shouldCompact === undefined)) {
      await fail(
        execution,
        version,
        new Error('Summarization returned an incomplete checkpoint.'),
        true,
        'validation',
        'validation',
        'INCOMPLETE_CHECKPOINT',
      );
      return false;
    }
    const { entries, messages, evidence } = await withPermit(execution, async () => {
      const branch = await contextBranch(execution, true);
      return {
        evidence: branch.evidence,
        entries: branch.entries,
        messages: await canonical(execution, branch.entries),
      };
    });
    if (!alive(version)) return false;
    if (protocolLeak(decision.summary, promptLineage(evidence))) {
      await fail(
        execution,
        version,
        new Error('Checkpoint intent unsupported by user evidence.'),
        true,
        'validation',
        'validation',
        'UNSUPPORTED_INTENT',
      );
      return false;
    }
    // Persisted legacy pending summaries lack canonical evidence. Retry rather than fabricate a retained tail.
    const tail = snapshot && tailAfter(snapshot, messages);
    if (!tail) {
      const currentCompacted = activeNativeCompaction(entries);
      if (
        snapshotNativeCompactionId !== undefined &&
        currentCompacted &&
        currentCompacted.id !== snapshotNativeCompactionId &&
        currentCompacted.id !== lastNativeCompactionId
      ) {
        await reconcileSupersedingNativeCompaction(execution, currentCompacted);
        return false;
      }
      await fail(
        execution,
        version,
        new Error('Canonical checkpoint evidence changed; summary must be regenerated.'),
        false,
        'evidence_changed',
      );
      return false;
    }
    // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
    const assistantIdle = state.reason === 'bot_idle';
    const pass = requestPass();
    // A summary can finish after a model, mode or live window change. Recheck before applying it.
    const activity = await execution.session.activity();
    const idle = activity.isIdle;
    const current = await execution.session.contextUsage?.();
    const idleBlocked =
      assistantIdle &&
      (!idle ||
        activity.hasPendingMessages ||
        mainPlanning() ||
        !configured(execution).enabled ||
        (await fenced(execution)) ||
        !(await trustedAssistant(execution)));
    if (!alive(version)) return false;
    if (
      assistantIdle
        ? idleBlocked
        : recheckQueue(current?.contextWindow) &&
          (!current ||
            typeof current.tokens !== 'number' ||
            !Number.isFinite(current.tokens) ||
            current.tokens < thresholdsFor(execution, current.contextWindow)[pass])
    ) {
      state.phase = 'waiting';
      clear();
      await persist(execution, version);
      return false;
    }
    if (pass === 1 || (pass === 2 && (mainPlanning() || decision.shouldCompact !== true))) {
      await execution.session.appendCustomEntry(CHECKPOINT_MESSAGE_TYPE, {
        ...checkpointRequestDetails(state.cycle, pass, state.requestId),
        timestamp: Date.now(),
        summary: decision.summary,
      });
      if (!alive(version)) return false;
      previousSnapshot = snapshot;
      state.latestCheckpointSnapshotLeafId = state.snapshotLeafId;
      state.checkpointQueue = state.checkpointQueue.filter((item) => item !== pass);
      state.pass = pass === 1 ? 2 : 3;
      state.phase = 'waiting';
      state.invalidAttempts = 0;
      clear();
      await persist(execution, version);
      scheduleMirror(execution);
      return false;
    }
    const files = mergeFileDetails(state, fileOperationsFromMessages(messages));
    const details: AutocompactContextDetails = {
      ...files,
      poAutocompact: {
        version: STATE_VERSION,
        cycle: state.cycle,
        pass,
        requestId: state.requestId,
        snapshotLeafId: state.snapshotLeafId,
        tokensBefore: state.snapshotTokens ?? 0,
      },
      retainedMessages: tail,
    };
    // The commit is one visible compaction for the host lifecycle, so admission stays busy across all four writes.
    const lifecycle = lifecycleOf(execution);
    lifecycle?.offerEvent({ type: 'CompactionStart', reason: 'autocompact_apply' });
    let committedAttributes: ReturnType<typeof attributes>;
    let runtimeAttributes: Awaited<ReturnType<typeof runtimeState>>;
    let committed = false;
    try {
      // The marker heads native context, so native compaction and context reads skip everything before it.
      const id = await appendMessage(
        {
          type: CONTEXT_MESSAGE_TYPE,
          text: withCanonicalFileSections(decision.summary, files),
          display: false,
          details,
        },
        {
          resetContext: {
            compactionTokensBefore: details.poAutocompact.tokensBefore,
            retainedMessages: tail as unknown as Record<string, unknown>[],
          },
        },
      );
      if (!alive(version) || !id) return false;
      await execution.session.setLabel?.(id, `autocompact:c${state.cycle}:p${pass}`);
      if (!alive(version)) return false;
      // Recover only what the checkpoint cut away: entries before the marker.
      runtimeAttributes = await runtimeState(
        execution,
        await policyEntries(execution),
        version,
        appendMessage,
        Number.isSafeInteger(Number(id)) && Number(id) > 1 ? String(Number(id) - 1) : undefined,
      );
      if (!alive(version)) return false;
      committedAttributes = attributes();
      state.readFiles = files.readFiles;
      state.modifiedFiles = files.modifiedFiles;
      resetCycle();
      await persist(execution, version);
      committed = true;
    } finally {
      lifecycle?.offerEvent({ type: 'CompactionEnd', ok: committed });
    }
    scheduleMirror(execution);
    if (!alive(version)) return false;
    await (telemetry.recordDebug ?? telemetry.recordEvent).call(telemetry, AUTOCOMPACT_EVENT.contextCommitted, {
      ...committedAttributes,
      'autocompact.message_count.before': messages.length,
      'autocompact.message_count.retained': tail.length,
      'autocompact.apply_mode': idle ? 'idle' : 'turn_end',
      ...runtimeAttributes,
    });
    // A yielded approval resumes the session itself; a synthetic resume now would run the agent before the person decides.
    const resume =
      idle &&
      !assistantIdle &&
      alive(version) &&
      !(await scope
        ?.resolve(PO_APPROVAL_CONTRACT)
        ?.blocksAutomaticResume?.()
        .catch(() => false)) &&
      alive(version) &&
      // D2: a stopped, paused or switching conversation discards the synthetic resume rather than holding it.
      !(await fenced(execution)) &&
      alive(version) &&
      // An outcome delivered mid-commit may already have started a turn.
      (await execution.session.activity()).isIdle;
    // A custom message, not a prompt: the model reads the instruction, the transcript shows a notice.
    if (resume && alive(version))
      await execution.session.admitMessage?.(
        {
          type: RESUME_MESSAGE_TYPE,
          text: "Asynchronous compaction completed. Continue from the compacted checkpoint's immediate next action without repeating completed work. Recover earlier subagent or plan findings with history.subagents() and history.read() before exploring again.",
          display: true,
          details: { notice: 'Context compacted · continuing' },
        },
        'steer',
        `${RESUME_MESSAGE_TYPE}:${details.poAutocompact.requestId}`,
      );
    return true;
  };
  const ensureCheckpointBoundary = (execution: PoHeadlessExecutionContext) => {
    if (checkpointBoundary) return;
    if (!execution.session.registerCheckpointBoundary) throw new Error('Native checkpoint boundaries are unavailable.');
    checkpointBoundary = execution.session.registerCheckpointBoundary(async (boundary) => {
      if (!active || navigating || boundary.signal?.aborted) return;
      const current = context ?? execution;
      await enqueue(() =>
        boundary.signal?.aborted ? Promise.resolve() : progress(current, true, boundary.appendMessage.bind(boundary)),
      );
    });
  };
  const advance = async (
    execution: PoHeadlessExecutionContext,
    allowBusy = false,
    appendMessage = checkpointBoundary?.appendMessage.bind(checkpointBoundary),
    idleAttempt?: AbortSignal,
  ) => {
    const version = generation;
    context = execution;
    const activity = await execution.session.activity();
    if (!alive(version) || activity.hasPendingMessages || (idleAttempt && (!activity.isIdle || idleAttempt.aborted)))
      return;
    if (idleAttempt && !(await trustedAssistant(execution))) return;
    if (appendMessage && (activity.isIdle || allowBusy)) {
      if (await applyReady(execution, version, appendMessage)) return;
    }
    if (!alive(version) || state.phase !== 'waiting') return;
    const configuration = configured(execution);
    if (!configuration.enabled || !execution.session.contextUsage || !execution.textCompletion?.summarize) return;
    const usage = await execution.session.contextUsage();
    if (
      !alive(version) ||
      !usage ||
      typeof usage.tokens !== 'number' ||
      !Number.isFinite(usage.tokens) ||
      usage.tokens < 0
    )
      return;
    const tokens = usage.tokens;
    if (
      idleAttempt &&
      (state.baselinePending ||
        state.exhaustedPasses.includes(3) ||
        tokens < ASSISTANT_IDLE_COMPACTION.minTokens ||
        tokens - state.baselineTokens < ASSISTANT_IDLE_COMPACTION.minGrowthTokens)
    )
      return;
    if (idleAttempt && mainPlanning()) return;
    const thresholds = thresholdsFor(execution, usage.contextWindow);
    if (recheckQueue(usage.contextWindow))
      state.checkpointQueue = state.checkpointQueue.filter((pass) => tokens >= thresholds[pass]);
    state.queueWindow = usage.contextWindow;
    state.queuePlanning = mainPlanning();
    if (
      !idleAttempt &&
      !state.baselinePending &&
      !state.checkpointQueue.length &&
      !([1, 2, 3] as const).some(
        (pass) => pass >= state.pass && !state.exhaustedPasses.includes(pass) && tokens >= thresholds[pass],
      )
    )
      return;
    const { entries, checkpoint, evidence } = await contextBranch(execution, !state.baselinePending);
    if (!alive(version)) return;
    if (state.baselinePending) {
      if (!baselineUsageIsSettled(entries)) return;
      state.baselineTokens = usage.tokens;
      state.baselinePending = false;
      await persist(execution, version);
      return;
    }
    const currentLeaf = leaf(entries);
    if (currentLeaf === state.lastAttemptLeafId) return;
    for (const pass of idleAttempt ? [] : ([1, 2, 3] as const)) {
      if (
        pass >= state.pass &&
        !state.checkpointQueue.includes(pass) &&
        !state.exhaustedPasses.includes(pass) &&
        usage.tokens >= thresholds[pass]
      )
        state.checkpointQueue.push(pass);
    }
    const pass = idleAttempt ? 3 : state.checkpointQueue[0];
    if (!pass) return;
    if (!idleAttempt) state.pass = pass;
    const checkpointEntries = await policyEntries(execution, pass > 1 ? checkpoint : undefined);
    const messages = await canonical(execution, entries);
    const steering = await contributionSnapshot(execution);
    const taggedHistory = await loadTaggedHistoryDigest(execution, undefined, telemetry);
    if (!alive(version)) return;
    const lineage = promptLineage(evidence);
    const prior = pass > 1 ? checkpointSummaryFromEntry(latestCheckpointArtifactEntry(checkpointEntries)) : undefined;
    const previous = prior && !protocolLeak(prior, lineage) ? prior : undefined;
    const delta = previous && previousSnapshot ? tailAfter(previousSnapshot, messages) : undefined;
    const checkpointPrompt = await composeModelPrompt(AUTOCOMPACT_CHECKPOINT_PROMPT, {
      pass,
      toolRecovery: false,
    });
    const summaryInput = {
      messages: delta ?? messages,
      protocol: checkpointPrompt.text,
      steering: [
        steeringEnvelope({
          plan: latestPlanSnapshot(checkpointEntries),
          contextContributions: steering,
          readFiles: state.readFiles,
          modifiedFiles: state.modifiedFiles,
          ...(taggedHistory ? { taggedHistory } : {}),
        }),
        lineage.block ||
          (prior && !previous ? 'Unresolved: previous checkpoint intent lacks genuine user evidence.' : ''),
        anchorProjection(evidence, usage).block,
      ]
        .filter(Boolean)
        .join('\n'),
      ...(previous ? { previousSummary: previous } : {}),
    };
    if (
      rejectedSummary &&
      rejectedSummary.protocol === summaryInput.protocol &&
      rejectedSummary.steering === summaryInput.steering &&
      rejectedSummary.previousSummary === summaryInput.previousSummary &&
      tailAfter(rejectedSummary.messages, summaryInput.messages)?.length === 0
    )
      return;
    // A provider still loading after resume is not a failed attempt: wait for a later turn.
    const preflight = summaryReference(execution, configuration);
    if (!preflight.reference && (await tierReferences(execution, preflight.tier)).length === 0) return;
    if (idleAttempt) {
      const current = await execution.session.activity();
      if (!alive(version) || idleAttempt.aborted || !current.isIdle || current.hasPendingMessages) return;
      if (mainPlanning()) return;
      // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
      state.reason = 'bot_idle';
    }
    rejectedSummary = undefined;
    snapshot = messages;
    snapshotNativeCompactionId = activeNativeCompaction(entries)?.id ?? null;
    const requestId = createRequestId(execution.sessionId, state.cycle, pass, currentLeaf);
    state.phase = 'checkpoint_pending';
    state.requestId = requestId;
    state.snapshotLeafId = currentLeaf;
    state.snapshotTokens = usage.tokens;
    delete state.lastAttemptLeafId;
    delete state.pendingCheckpoint;
    await persist(execution, version);
    if (!alive(version)) return;
    degraded = false;
    // The checkpoint fiber owns this signal: interrupting it (replacement, navigation, stop) cancels the summary.
    const local = new AbortController();
    const signal = local.signal;
    const requestAttributes: AutocompactEventAttributes = {
      ...attributes(),
      'autocompact.message_count.before': messages.length,
      'autocompact.context_window': usage.contextWindow,
      'autocompact.context_window_source':
        'contextWindowSource' in usage && usage.contextWindowSource === 'runtime' ? 'runtime' : 'registered',
      'autocompact.threshold.pass1': thresholds[1],
      'autocompact.threshold.pass2': thresholds[2],
      'autocompact.threshold.pass3': thresholds[3],
      // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
      'autocompact.trigger': idleAttempt ? 'bot_idle' : 'threshold',
      'autocompact.main_planning': mainPlanning(),
      'autocompact.prompt.source': checkpointPrompt.source,
      'autocompact.prompt.revision': checkpointPrompt.revision,
    };
    let failureKind: 'configuration' | 'unknown' | 'persistence' = 'configuration';
    let failurePhase = 'summary_slot';
    let modelCallStarted: number | undefined;
    forkCheckpoint(
      Effect.gen(function* () {
        const completion = Effect.tryPromise({
          try: () =>
            telemetry.runInSpan('po_autocompact.checkpoint', requestAttributes, async () => {
              const selected = await summaryModel(execution, configuration);
              if (!selected.reference) throw new Error('No configured summary model is available.');
              failureKind = 'unknown';
              if (!alive(version) || signal.aborted) return '';
              requestAttributes['autocompact.model'] = selected.reference;
              if (selected.thinking) requestAttributes['autocompact.thinking'] = selected.thinking;
              await run(
                bestEffort(() =>
                  (telemetry.recordDebug ?? telemetry.recordEvent).call(
                    telemetry,
                    AUTOCOMPACT_EVENT.checkpointStarted,
                    requestAttributes,
                  ),
                ),
              );
              modelCallStarted = Date.now();
              const releaseSummarySlot = dependencies.acquireSummarySlot
                ? await dependencies.acquireSummarySlot(signal)
                : undefined;
              try {
                if (!alive(version) || signal.aborted) return '';
                return await withPermit(execution, async (permit) => {
                  const input = {
                    ...summaryInput,
                    messages: summaryInput.messages as unknown as Record<string, unknown>[],
                    signal: permit ? AbortSignal.any([signal, permit]) : signal,
                    incremental: mainPlanning(),
                  };
                  failurePhase = 'summary';
                  const summarize = async (part: typeof input) => {
                    const { text } = await summarizeWithFallback(
                      execution,
                      selected,
                      part,
                      (fallbackRef, fallbackThinking) => {
                        requestAttributes['autocompact.model'] = fallbackRef;
                        if (fallbackThinking) requestAttributes['autocompact.thinking'] = fallbackThinking;
                        else delete requestAttributes['autocompact.thinking'];
                      },
                    );
                    return text;
                  };
                  return incrementalSummary(input, summarize);
                });
              } finally {
                releaseSummarySlot?.();
              }
            }),
          catch: (cause) => new AutocompactCallbackFailure({ cause }),
        });
        const record = Effect.flatMap(completion, (summary) =>
          Effect.tryPromise({
            try: async () => {
              failurePhase = 'checkpoint';
              const modelCallMs = modelCallStarted === undefined ? undefined : Date.now() - modelCallStarted;
              await enqueue(async () => {
                if (!alive(version) || signal.aborted || state.requestId !== requestId) return;
                if (!summary.trim()) {
                  await fail(
                    execution,
                    version,
                    new Error('Summarization returned an empty checkpoint.'),
                    false,
                    'empty_checkpoint',
                  );
                  return;
                }
                state.phase = 'checkpoint_ready';
                lastNotifiedFailure = undefined;
                state.pendingCheckpoint = summary.trim();
                failureKind = 'persistence';
                await persist(execution, version);
                failureKind = 'unknown';
                if (!alive(version)) return;
                await run(
                  bestEffort(() =>
                    telemetry.recordEvent(AUTOCOMPACT_EVENT.checkpointCompleted, {
                      ...requestAttributes,
                      'autocompact.checkpoint.characters': summary.length,
                      ...(modelCallMs === undefined ? {} : { 'autocompact.model_call_ms': modelCallMs }),
                    }),
                  ),
                );
                if ((await execution.session.activity()).isIdle && alive(version)) await progress(execution);
              });
            },
            catch: (cause) => new AutocompactCallbackFailure({ cause }),
          }),
        );
        yield* record.pipe(
          Effect.catch((error) =>
            Effect.tryPromise({
              try: async () => {
                await enqueue(async () => {
                  if (alive(version) && state.requestId === requestId) {
                    const tooLarge = isSummaryInputTooLarge(error.cause);
                    if (tooLarge) rejectedSummary = summaryInput;
                    await fail(
                      execution,
                      version,
                      error.cause,
                      false,
                      failureKind,
                      failureKind === 'configuration'
                        ? 'model_selection'
                        : failureKind === 'persistence'
                          ? 'persistence'
                          : failurePhase,
                    );
                  }
                });
              },
              catch: (cause) => new AutocompactCallbackFailure({ cause }),
            }),
          ),
          Effect.catch((error) =>
            bestEffort(() =>
              telemetry.recordError(AUTOCOMPACT_EVENT.checkpointFailed, error.cause, {
                ...requestAttributes,
                'failure.kind': 'recovery',
              }),
            ),
          ),
        );
      }).pipe(Effect.onInterrupt(() => Effect.sync(() => local.abort(new Error('Autocompact checkpoint cancelled.'))))),
    );
  };
  const progress = async (
    execution: PoHeadlessExecutionContext,
    allowBusy = false,
    appendMessage?: Parameters<typeof advance>[2],
    idleAttempt?: AbortSignal,
  ) => {
    const version = generation;
    try {
      bindLifecycle(execution);
      ensureCheckpointBoundary(execution);
      await advance(execution, allowBusy, appendMessage, idleAttempt);
    } catch (error) {
      try {
        await fail(execution, version, error, false, 'persistence', 'persistence');
      } finally {
        // Infrastructure failures can recover without a new conversation leaf.
        if (alive(version)) delete state.lastAttemptLeafId;
      }
    }
  };
  let idleAttempt: AbortController | undefined;
  const cancelIdleTimer = () => {
    idleAttempt?.abort();
    idleAttempt = undefined;
  };
  const retireIdle = async (execution: PoHeadlessExecutionContext) => {
    cancelIdleTimer();
    // Never interrupt a threshold checkpoint on a designation change or a new turn.
    // po-assistant-terminology: ignore - persisted compaction reason kept for read-compat
    if (state.reason !== 'bot_idle') return;
    const version = generation;
    await clearCheckpoint();
    if (!alive(version)) return;
    state.phase = 'waiting';
    clear();
    await persist(execution, version);
  };
  const scheduleIdle = async (execution: PoHeadlessExecutionContext, designationChanged = false) => {
    const version = generation;
    try {
      const trusted = configured(execution).enabled && (await trustedAssistant(execution));
      if (!alive(version)) return;
      if (!trusted) return await retireIdle(execution);
      // Wake settings also update the marker. Do not restart an existing quiet period.
      if (designationChanged && idleAttempt) return;
      cancelIdleTimer();
      if (state.baselinePending) return;
      const attempt = new AbortController();
      idleAttempt = attempt;
      const activity = await execution.session.activity();
      if (!alive(version) || attempt.signal.aborted || !activity.isIdle || activity.hasPendingMessages) return;
      const minutes = configured(execution).assistantIdleMinutes ?? ASSISTANT_IDLE_COMPACTION.minutes;
      const baseMs = minutes * 60_000;
      const jitterBound = dependencies.idleJitterMs ?? Math.min(15_000, Math.floor(baseMs * 0.1));
      const jitterMs = jitterBound > 0 ? Math.floor((dependencies.random ?? Math.random)() * jitterBound) : 0;
      scheduleAttempt(
        execution,
        baseMs + jitterMs,
        attempt.signal,
        bestEffort(async () => {
          if (alive(version) && !attempt.signal.aborted && !(await fenced(execution)))
            return enqueue(() => progress(execution, false, undefined, attempt.signal));
          return undefined;
        }),
      );
    } catch (error) {
      await telemetry.recordError(AUTOCOMPACT_EVENT.checkpointFailed, error, { 'failure.kind': 'configuration' });
    }
  };
  const load = async (execution: PoHeadlessExecutionContext) => {
    if (!active) return;
    cancelIdleTimer();
    navigating = false;
    generation += 1;
    const version = generation;
    await clearCheckpoint();
    context = execution;
    bindLifecycle(execution);
    applied.clear();
    invalid.clear();
    lastNotifiedFailure = undefined;
    const saved = await execution.session.customSnapshot?.(STATE_CUSTOM_TYPE);
    if (!alive(version)) return;
    const entry = (saved?.available ? saved.entry : undefined) as unknown as CompactionPolicyEntry | undefined;
    const data =
      entry?.type === 'custom' && entry.data && typeof entry.data === 'object'
        ? (entry.data as Record<string, unknown>)
        : undefined;
    state = parseState(data) ?? createInitialState();
    lastNativeCompactionId = typeof data?.nativeLastCompactionId === 'string' ? data.nativeLastCompactionId : undefined;
    const validMessages = (value: unknown): value is AutocompactMessage[] =>
      Array.isArray(value) &&
      value.every((message) => message && typeof message === 'object' && typeof message.role === 'string');
    snapshotNativeCompactionId = undefined;
    snapshot = validMessages(data?.nativeSnapshot) ? data.nativeSnapshot : undefined;
    previousSnapshot = validMessages(data?.nativePreviousSnapshot) ? data.nativePreviousSnapshot : undefined;
    // A marker can commit before its following state entry. Recover only the exact
    // request after the saved state, rather than retrying against already-compacted evidence.
    if (entry?.id && state.phase === 'checkpoint_ready' && state.requestId) {
      const artifacts = await matching(
        execution,
        (item) =>
          (item.type === 'custom' && item.customType === CHECKPOINT_MESSAGE_TYPE) ||
          customMessage(item)?.customType === CONTEXT_MESSAGE_TYPE,
        entry?.id,
      );
      const committed = artifacts.findLast((item) => {
        const message = item.type === 'message' ? item.message : undefined;
        if (message?.role !== 'custom' || message.customType !== CONTEXT_MESSAGE_TYPE) return false;
        const details = contextDetailsFromUnknown(message.details);
        return (
          details !== undefined &&
          details.poAutocompact.requestId === state.requestId &&
          details.poAutocompact.cycle === state.cycle &&
          details.poAutocompact.pass === requestPass() &&
          details.poAutocompact.snapshotLeafId === state.snapshotLeafId &&
          isStructuredCheckpoint(checkpointSummaryFromEntry(item) ?? '')
        );
      });
      if (committed?.type === 'message' && committed.message.role === 'custom') {
        const details = contextDetailsFromUnknown(committed.message.details)!;
        state.readFiles = details.readFiles;
        state.modifiedFiles = details.modifiedFiles;
        resetCycle();
        await persist(execution, version);
      } else {
        const staged = artifacts.findLast((item) => {
          if (item.type !== 'custom' || item.customType !== CHECKPOINT_MESSAGE_TYPE) return false;
          const details = item.data as Record<string, unknown> | undefined;
          return (
            details?.version === STATE_VERSION &&
            details.requestId === state.requestId &&
            details.cycle === state.cycle &&
            details.pass === state.pass &&
            isStructuredCheckpoint(checkpointSummaryFromEntry(item) ?? '')
          );
        });
        if (staged && (state.pass === 1 || state.pass === 2)) {
          previousSnapshot = snapshot;
          state.latestCheckpointSnapshotLeafId = state.snapshotLeafId;
          state.checkpointQueue = state.checkpointQueue.filter((pass) => pass !== state.pass);
          state.pass = state.pass === 1 ? 2 : 3;
          state.phase = 'waiting';
          state.invalidAttempts = 0;
          clear();
          await persist(execution, version);
        }
      }
    }
    // Repair Po-owned post-commit state if a durable native compaction landed whose state write did not complete.
    if (alive(version) && entry?.id) {
      // A pending or ready state write can be newer than the native cut that invalidated its evidence.
      const latestCompacted =
        (state.phase === 'checkpoint_pending' || state.phase === 'checkpoint_ready') &&
        state.snapshotLeafId &&
        state.snapshotLeafId !== 'root'
          ? await nativeCompactionAfterSnapshot(execution, state.snapshotLeafId)
          : (await matching(execution, (item) => item.type === 'compaction', entry.id)).at(-1);
      if (alive(version) && latestCompacted?.type === 'compaction' && latestCompacted.id !== lastNativeCompactionId) {
        await reconcileNativeCompaction(execution, latestCompacted, version);
      }
    }
    if (state.phase === 'checkpoint_ready' && snapshot) {
      const { entries } = await contextBranch(execution);
      if (!alive(version)) return;
      snapshotNativeCompactionId = activeNativeCompaction(entries)?.id ?? null;
    }
    if (state.phase !== 'waiting' && (state.phase !== 'checkpoint_ready' || !snapshot)) {
      // ponytail: snapshot-free pending work regenerates after restart; durable prefix reconstruction can avoid this cost later.
      state.phase = 'waiting';
      clear();
      delete state.lastAttemptLeafId;
      await persist(execution, version);
    }
    if (!alive(version)) return;
    // Applying a restored checkpoint reads context and admits messages, which startup hooks run too early for.
    const { session } = execution;
    if (session.admissionReady === false && session.onAdmissionReady) {
      const stop = session.onAdmissionReady(async () => {
        stop();
        if (alive(version)) await enqueue(() => progress(execution));
      });
      scheduleMirror(execution);
      return;
    }
    const progressed = enqueue(() => progress(execution));
    scheduleMirror(execution);
    await progressed;
    if (alive(version)) await enqueue(() => scheduleIdle(execution));
  };
  const restore = async (execution: PoHeadlessExecutionContext) => {
    const version = generation + 1;
    try {
      await load(execution);
    } catch (error) {
      await fail(execution, version, error, false, 'persistence', 'restore');
    }
  };
  // Stops background work while storage is still open; safe to repeat from stop().
  const quiesce = async () => {
    active = false;
    unregisterAssistant?.();
    unregisterAssistant = undefined;
    cancelIdleTimer();
    checkpointBoundary?.dispose();
    checkpointBoundary = undefined;
    generation += 1;
    await Promise.all([clearCheckpoint(), clearIdle()]);
    await drain();
    context?.client.setStatus(STATUS_KEY, undefined);
  };
  function bindLifecycle(execution: PoHeadlessExecutionContext) {
    if (!active) return;
    unregisterAssistant ??= execution.onTrustedAssistantChanged?.(() => {
      if (!active || navigating) return;
      fork(bestEffort(() => enqueue(() => scheduleIdle(context ?? execution, true))));
    });
    if (unregisterBeforeDispose) return;
    unregisterBeforeDispose = lifecycleOf(execution)?.onBeforeDispose(quiesce);
  }
  const hooks: PoHeadlessHook[] = [
    { event: 'session_ready', handle: (_event, execution) => restore(execution) },
    {
      event: 'session_tree',
      handle: (event, execution) => {
        if (!active) return;
        if (event.status === 'started') {
          cancelIdleTimer();
          navigating = true;
          generation += 1;
          void clearCheckpoint();
          return;
        }
        return restore(execution);
      },
    },
    {
      event: 'agent_start',
      handle: (_event, execution) => {
        cancelIdleTimer();
        return enqueue(() => retireIdle(execution));
      },
    },
    {
      event: 'turn_end',
      handle: (_event, execution) => {
        cancelIdleTimer();
        return enqueue(() => progress(execution));
      },
    },
    {
      event: 'agent_settled',
      handle: async (event, execution) => {
        if (event.aborted === true) {
          cancelIdleTimer();
          // A person's Stop retires the in-flight checkpoint and must not arm another automatic attempt.
          await enqueue(async () => {
            await clearCheckpoint();
            generation += 1;
            if (state.phase !== 'checkpoint_pending' && state.phase !== 'checkpoint_ready') return;
            state.lastAttemptLeafId = state.snapshotLeafId;
            state.phase = 'waiting';
            clear();
            await persist(execution, generation);
          });
          return;
        }
        const version = generation;
        await enqueue(() => progress(execution));
        if (alive(version)) await enqueue(() => scheduleIdle(execution));
      },
    },
    {
      event: 'session_before_compact',
      handle: (event, execution) => {
        if (!active || navigating) return;
        if (event.reason === 'manual') return compactPrefix(event, execution);
        if (
          event.reason === 'threshold' &&
          !degraded &&
          configured(execution).enabled &&
          (state.phase === 'checkpoint_pending' || state.phase === 'checkpoint_ready')
        )
          return { cancel: true };
        if (antigravity(execution.model) && (event.reason === 'overflow' || event.reason === 'threshold'))
          return compactPrefix(event, execution);
        return undefined;
      },
    },
    {
      event: 'context',
      async handle(event, execution) {
        if (!active || navigating || !Array.isArray(event.messages)) return;
        const started = Date.now();
        const phases: Record<string, number | boolean> = {};
        let phaseStart = started;
        const finish = (phase: string) => {
          const now = Date.now();
          phases[phase + '_ms'] = now - phaseStart;
          phaseStart = now;
        };
        const conversation = execution.session.conversationId;
        try {
          const version = generation;
          const current = () => alive(version) && execution.session.conversationId === conversation;
          const boundary = await contextBoundary(execution, version);
          finish('branch');
          phases.branch_visited = boundary.visited;
          phases.prefix_reused = boundary.reused;
          if (!current() || (!boundary.marker && !boundary.native)) return;
          const projection = projectContextMessages(
            event.messages as AutocompactMessage[],
            boundary.marker ? [boundary.marker] : [],
          );
          finish('projection');
          if (projection.invalidMarker) {
            const id = boundary.leafId ?? 'root';
            if (!invalid.has(id)) {
              invalid.add(id);
              await telemetry.recordError(
                AUTOCOMPACT_EVENT.contextMarkerInvalid,
                new Error('Po autocompact context marker is malformed.'),
                { ...attributes(), 'autocompact.leaf_id': id },
              );
            }
            return;
          }

          if (projection.marker && !applied.has(projection.marker.requestId)) {
            applied.add(projection.marker.requestId);
            await (telemetry.recordDebug ?? telemetry.recordEvent).call(telemetry, AUTOCOMPACT_EVENT.contextApplied, {
              ...attributes(),
              'autocompact.request.id': projection.marker.requestId,
              'autocompact.cycle': projection.marker.cycle,
              'autocompact.pass': projection.marker.pass,
              'autocompact.snapshot_leaf_id': projection.marker.snapshotLeafId,
              'autocompact.tokens_before': projection.marker.tokensBefore,
              'autocompact.message_count.before': event.messages.length,
              'autocompact.message_count.after': projection.messages.length,
              'autocompact.message_count.retained': projection.retainedMessageCount,
            });
          }
          finish('telemetry');
          if (!current()) return;
          let messages = projection.messages;
          // A write-maintained negative snapshot keeps the ordinary context path boundary-limited.
          const latest = await execution.session.customSnapshot?.(ANCHOR_CUSTOM_TYPE);
          finish('snapshot');
          if (!current()) return;
          if (!latest?.available || latest.entry) {
            const evidence = await matching(execution, evidenceRecord);
            finish('evidence');
            if (!current()) return;
            const usage = await execution.session.contextUsage?.();
            finish('usage');
            if (!current()) return;
            const { block, budget } = anchorProjection(evidence, usage, messages);
            projectedBudget = { version, budget };
            if (
              block &&
              !messages.some((message) => message.role === 'custom' && message.customType === ANCHOR_CUSTOM_TYPE)
            ) {
              const history: AutocompactMessage = {
                role: 'custom',
                customType: ANCHOR_CUSTOM_TYPE,
                display: false,
                content: block,
                timestamp: Date.now(),
              };
              // Place historical context before live turns, never between a tool call and result.
              messages =
                messages[0]?.role === 'compactionSummary'
                  ? [messages[0], history, ...messages.slice(1)]
                  : [history, ...messages];
            }
          }
          finish('anchors');
          return current() && messages !== event.messages ? { messages } : undefined;
        } finally {
          const hookMs = Date.now() - started;
          if (active && hookMs >= SLOW_CONTEXT_HOOK_MS)
            await telemetry.recordWarning(AUTOCOMPACT_EVENT.contextHookSlow, undefined, {
              ...attributes(),
              ...phases,
              hook_ms: hookMs,
              'autocompact.message_count': event.messages.length,
            });
        }
      },
    },
    {
      event: 'session_compact',
      handle: (event, execution) => {
        if (
          !active ||
          event.status !== 'completed' ||
          typeof event.entryId !== 'string' ||
          event.entryId === lastNativeCompactionId
        )
          return;
        const observedGeneration = generation;
        return enqueue(async () => {
          const entries = (await execution.session.entries({
            type: 'compaction',
            limit: 1,
          })) as unknown as CompactionPolicyEntry[];
          const compacted = entries[0];
          const attemptTag =
            compacted &&
            typeof compacted === 'object' &&
            'data' in compacted &&
            compacted.data &&
            typeof compacted.data === 'object' &&
            'summaryAttempt' in compacted.data &&
            typeof (compacted.data as { summaryAttempt?: unknown }).summaryAttempt === 'string'
              ? (compacted.data as { summaryAttempt: string }).summaryAttempt
              : undefined;
          if (
            !alive(observedGeneration) ||
            !compacted ||
            compacted.type !== 'compaction' ||
            compacted.id !== event.entryId ||
            compacted.id === lastNativeCompactionId ||
            (attemptTag !== undefined && reconciledSummaryAttempts.has(attemptTag))
          )
            return;
          if (attemptTag !== undefined) reconciledSummaryAttempts.add(attemptTag);
          await reconcileSupersedingNativeCompaction(execution, compacted, event);
        });
      },
    },
  ];
  return {
    hooks,
    async snapshot() {
      const version = generation;
      if (!context || !alive(version)) throw new Error('Autocompact session unavailable.');
      const entries = await matching(context, (entry) => isHistoryEntry(entry) || evidenceRecord(entry));
      const budget =
        projectedBudget?.version === version
          ? projectedBudget.budget
          : anchorProjection(entries, await context.session.contextUsage?.()).budget;
      if (!alive(version)) throw new Error('Autocompact branch changed.');
      return { entries, cycle: state.cycle, phase: state.phase, budget };
    },
    async mutate(action, entryId, check) {
      const version = generation;
      const execution = context;
      if (!execution || !alive(version)) throw new Error('Autocompact session unavailable.');
      const branch = execution.session.conversationId;
      let changed = false;
      await enqueue(async () => {
        check();
        const entries = await matching(execution, evidenceRecord);
        const data = anchorChange(entries, action, entryId, Date.now());
        check();
        if (!alive(version) || execution.session.conversationId !== branch)
          throw new Error('Autocompact branch changed.');
        if (!data) return;
        await execution.session.appendCustomEntry(ANCHOR_CUSTOM_TYPE, data);
        projectedBudget = undefined;
        changed = true;
      });
      if (!alive(version)) throw new Error('Autocompact branch changed.');
      return { changed, entryId };
    },
    async compactActiveTool(request) {
      const version = generation;
      const execution = context;
      if (!execution || !alive(version)) throw new Error('Autocompact session unavailable.');
      request.check();
      request.signal.throwIfAborted();
      if (mainPlanning()) {
        throw new Error('autocompact.compact is not available while Plan mode is active.');
      }
      const configuration = configured(execution);
      if (!configuration.enabled) {
        throw new Error('Autocompact is disabled for this session.');
      }
      if (!execution.textCompletion?.summarize) throw new Error('Summary completion is unavailable.');
      // An active tool may use configured auxiliary models, never an implicit session fallback.
      const selected = await summaryModel(execution, configuration, false);
      const reference = selected.reference;
      if (!reference) {
        throw new Error('No auxiliary summary model is available. Configure an autocompact model or the fast tier.');
      }
      const sessionBridge = execution.session as typeof execution.session & ActiveToolSessionBridge;
      if (!sessionBridge.compactActiveTool) {
        throw new Error('Host does not support synchronous active-tool compaction.');
      }

      // Reserve attempt briefly inside enqueue() and release semaphore before any reads/model calls/commit.
      let attemptId = '';
      await enqueue(async () => {
        request.check();
        request.signal.throwIfAborted();
        if (!alive(version)) throw new Error('Autocompact branch changed.');
        if (activeToolAttempt && activeToolAttempt.version === version) {
          throw Object.assign(new Error('Another active-tool compaction is already in progress on this session.'), {
            code: 'autocompact/conflict',
          });
        }
        const id = createRequestId(execution.sessionId, state.cycle, 3, request.toolCallId);
        activeToolAttempt = { attemptId: id, version, toolCallId: request.toolCallId };
        attemptId = id;
      });

      try {
        const committed = await sessionBridge.compactActiveTool({
          callId: request.toolCallId,
          summaryAttempt: attemptId,
          ...(request.prompt !== undefined ? { instructions: request.prompt } : {}),
          signal: request.signal,
          summarize: async (boundary) => {
            request.check();
            request.signal.throwIfAborted();
            if (!alive(version)) throw new Error('Autocompact branch changed.');
            const curated = await resolveCuratedContext({
              windowEntries: boundary.windowEntries,
              activeAssistantEntryId: boundary.firstKept,
              context: request.context,
              branchEdits: boundary.branchEdits,
              readEntriesById: execution.session.readEntriesById
                ? (ids) => execution.session.readEntriesById!(ids)
                : undefined,
              readBranchEdits: sessionBridge.readBranchEdits ? () => sessionBridge.readBranchEdits!() : undefined,
            });
            request.check();
            request.signal.throwIfAborted();
            // Collect branch-wide evidence so distant anchors and prompt lineage are preserved.
            const branchEvidence = await matching(execution, evidenceRecord);
            const usage = await execution.session.contextUsage?.();
            const lineage = promptLineage(branchEvidence);
            const anchorBlock = anchorProjection(branchEvidence, usage).block;
            const checkpointPrompt = await composeModelPrompt(AUTOCOMPACT_CHECKPOINT_PROMPT, {
              pass: 3,
              toolRecovery: false,
            });
            const summaryInput = {
              messages: curated.messages as unknown as Record<string, unknown>[],
              protocol: checkpointPrompt.text,
              steering: [lineage.block, anchorBlock].filter(Boolean).join('\n'),
              ...(curated.previousSummary !== undefined ? { previousSummary: curated.previousSummary } : {}),
              ...(request.prompt !== undefined ? { userFocus: request.prompt } : {}),
              signal: request.signal,
            };
            let model = reference;
            const rawText = await incrementalSummary(summaryInput, async (part) => {
              part.signal?.throwIfAborted();
              const result = await summarizeWithFallback(execution, selected, part);
              part.signal?.throwIfAborted();
              model = result.reference;
              return result.text;
            });
            request.check();
            request.signal.throwIfAborted();
            const { summary } = parseCheckpointDecision(rawText);
            if (!isStructuredCheckpoint(summary)) {
              throw new Error('Auxiliary summary model returned an incomplete checkpoint.');
            }
            if (protocolLeak(summary, lineage)) {
              throw new Error('Checkpoint intent unsupported by user evidence.');
            }
            return { summary, summarized: curated.summarized, model };
          },
        });
        await enqueue(async () => {
          reconciledSummaryAttempts.add(attemptId);
          if (activeToolAttempt?.attemptId === attemptId) activeToolAttempt = undefined;
          if (!alive(version)) return;
          const nextVersion = ++generation;
          await clearCheckpoint();
          resetCycle();
          lastNativeCompactionId = committed.entryId;
          projectedBudget = undefined;
          await persist(execution, nextVersion).catch(() => undefined);
          scheduleMirror(execution);
        });
        return {
          entryId: committed.entryId,
          summarized: committed.summarized,
          model: committed.model,
        };
      } finally {
        if (activeToolAttempt?.attemptId === attemptId) {
          await enqueue(async () => {
            if (activeToolAttempt?.attemptId === attemptId) activeToolAttempt = undefined;
          });
        }
      }
    },
    async contextFillReminder(execution) {
      const version = generation;
      const cycle = state.cycle;
      if (!active || !alive(version) || navigating) return '';
      if (
        (execution.caller !== undefined && execution.caller !== 'main') ||
        execution.restrictedTools !== undefined ||
        execution.currentChildRun?.() !== undefined ||
        execution.interaction === 'unattended'
      )
        return '';
      if (mainPlanning() || execution.selection?.state?.['mode']?.includes('plan')) return '';
      const api = execution.model?.api;
      if (api === 'claude-bridge' || api === 'antigravity-bridge') return '';
      const busyReminderState = () =>
        Boolean(activeToolAttempt) ||
        state.phase === 'checkpoint_pending' ||
        state.phase === 'checkpoint_ready' ||
        state.phase === 'compacting' ||
        state.checkpointQueue.length > 0;
      if (busyReminderState()) return '';
      const configuration = configured(execution);
      if (!configuration.enabled) return '';
      const usage = await execution.session.contextUsage?.();
      if (!active || !alive(version) || navigating || cycle !== state.cycle || mainPlanning() || busyReminderState())
        return '';
      if (
        !usage ||
        usage.tokens === null ||
        !Number.isFinite(usage.tokens) ||
        usage.tokens < 0 ||
        !Number.isFinite(usage.contextWindow) ||
        usage.contextWindow <= 0
      )
        return '';
      const percent = Math.floor((usage.tokens / usage.contextWindow) * 100);
      if (!Number.isFinite(percent) || percent < 0) return '';
      let crossed = 0;
      for (const milestone of CONTEXT_FILL_REMINDER_MILESTONES) {
        if (percent >= milestone) crossed = milestone;
      }
      if (crossed === 0) return '';
      const acknowledgedBand = () =>
        acknowledgedReminder?.version === version && acknowledgedReminder.cycle === cycle
          ? acknowledgedReminder.milestone
          : 0;
      if (crossed <= acknowledgedBand()) return '';
      execution.onRequestDispatch?.(() => {
        if (alive(version) && cycle === state.cycle && crossed > acknowledgedBand()) {
          acknowledgedReminder = { version, cycle, milestone: crossed };
        }
      });
      return `Context is ${percent}% full. Call autocompact.compact() when useful, using visible entry IDs to drop noise or select key entries.`;
    },
    attach(scope) {
      const stopFooter = scope.follow(PO_UI_HUB_CONTRACT, (hub) => {
        const contribution = hub.registerFooter({
          source: FOOTER_SOURCE,
          id: 'autocompact',
          order: FOOTER_ORDER,
        });
        footer = contribution;
        if (context && active) refreshStatus(context);
        return () => {
          contribution.dispose();
          if (footer === contribution) footer = undefined;
        };
      });
      const stopContributions = scope.follow(PO_CONTEXT_CONTRIBUTIONS_CONTRACT, (service) => {
        contributions = service;
        return () => {
          if (contributions === service) contributions = undefined;
        };
      });
      const stopPrompts = scope.follow(PO_MODEL_PROMPTS_CONTRACT, (service) =>
        service.register(AUTOCOMPACT_MODEL_PROMPTS),
      );
      return () => {
        stopFooter();
        stopContributions();
        stopPrompts();
      };
    },
    start: restore,
    async stop() {
      unregisterBeforeDispose?.();
      unregisterBeforeDispose = undefined;
      await quiesce();
      footer?.update(undefined);
      footer = undefined;
      context = undefined;
      contributions = undefined;
      await telemetry.shutdown();
    },
  };
}
