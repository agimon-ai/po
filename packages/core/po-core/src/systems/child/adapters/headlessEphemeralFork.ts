import {
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  type Conversation,
  type EntryId,
  type HarnessSettings,
} from '@agimon-ai/po-agent';
import type { PoHostTelemetryService } from '@agimon-ai/po-contract';
import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-contract/context';
import type { JsonObject, JsonValue } from '@agimon-ai/po-contract/json';
import { hashIdentifier } from '@agimon-ai/po-logsink/telemetry/core';
import type { AssistantMessage, Models, Usage } from '@earendil-works/pi-ai';
import { Effect } from 'effect';

import { runWithHostTelemetry } from '../../../services/hostTelemetry';
import type { PoTelemetry, PoTelemetryAttributes } from '../../../services/poTelemetry';
import type { DirectHarnessRuntime } from '../../../types/server/directHarnessRuntime';
import {
  createEphemeralFork,
  DEFAULT_EPHEMERAL_FORK_MAX_TURNS,
  DEFAULT_EPHEMERAL_FORK_TIMEOUT_MS,
  type EphemeralForkDriver,
  type ForkLaneActivity,
  type ForkObservedAssistant,
} from '../services/ephemeralFork';
import {
  addEphemeralForkUsage,
  extractEvaluationCorrelationId,
  sanitizeEphemeralForkUsage,
  toEphemeralForkUsageTelemetryAttributes,
} from '../services/ephemeralFork/usage';
import type {
  EphemeralFork,
  EphemeralForkOptions,
  EphemeralForkUsage,
  ParentContextCursor,
  PoEphemeralForkService,
} from '../types/ephemeralFork';
import {
  collectEntriesAfter,
  collectSeedableEntries,
  estimateMessageTokens,
  extractSystemPromptPrefix,
  extractTextFromContent,
  hasToolCalls,
  hasZeroUsage,
  latestEntryId,
  lookupModel,
  resolveParentModel,
  toThinkingLevel,
  wrapPrivateModels,
  wrapTool,
  type DirectHarnessTool,
} from './headlessEphemeralForkHelpers';

const EPHEMERAL_FORK_EXTENSION = 'po.ephemeral-fork';
const EPHEMERAL_FORK_PROMPT_SECTION = 'po-ephemeral-fork-prefix';
const CONTEXT_HEADROOM_RATIO = 0.85;
export const EPHEMERAL_FORK_USAGE_EVENT = 'ephemeral_fork.llm_usage';

export interface HeadlessEphemeralForkService extends PoEphemeralForkService {
  /** Aborts and disposes all open ephemeral forks owned by this session. */
  close(): Promise<void>;
}

export interface HeadlessEphemeralForkServiceOptions {
  readonly hostTelemetry?: PoHostTelemetryService;
  /** Bound parent session runtime. Never caller-supplied. */
  readonly runtime: DirectHarnessRuntime;
  /** Model registry used to instantiate the isolated private Harness. */
  readonly models: () => Models | Promise<Models>;
  /** Optional parent harness settings supplier for the private Harness. */
  readonly settings?: () => HarnessSettings | undefined;
  /** Optional live parent authorization check (e.g. session not disposed, authority intact). */
  readonly isAuthorized?: () => boolean | Promise<boolean>;
  /** Optional wall-clock override for deterministic tests. */
  readonly now?: () => number;
  /** Optional hard cap on timeoutMs imposed by the host runtime (e.g. Edge limits). */
  readonly maxTimeoutMs?: number;
  /**
   * Authoritative host-bound read-only tool factory. When supplied (always on real sessions),
   * caller-provided `options.tools` is ignored and cannot override or augment these tools.
   */
  readonly tools?: (
    allowedMembers?: EphemeralForkOptions['allowedMembers'],
    discoverForkReads?: EphemeralForkOptions['discoverForkReads'],
  ) => readonly DirectHarnessTool[];
  /** Optional host-owned telemetry emitter for authoritative per-call fork usage records. */
  readonly telemetry?: Pick<PoTelemetry, 'recordEvent'>;
}

/**
 * Creates a session-scoped `HeadlessEphemeralForkService` backed exclusively by `MemoryStorage`.
 *
 * Guarantees:
 * - Parent identity, active profile, and authority come solely from the bound session runtime.
 * - Never calls `parent.openLane()` or writes any entries/tasks/submissions into parent storage.
 * - Snapshots effective committed parent context via `parent.lane.context(ctx, { at: forkAt })`.
 * - Records each actual private provider call's usage once on the parent via `recordUsage` (`po/auxiliary`).
 */
export function createHeadlessEphemeralForkService(
  serviceOptions: HeadlessEphemeralForkServiceOptions,
): HeadlessEphemeralForkService {
  const { runtime } = serviceOptions;
  const activeForks = new Set<EphemeralFork>();
  let closed = false;

  const isServiceAuthorized = async (forkCheck?: () => boolean | Promise<boolean>): Promise<boolean> => {
    if (closed) return false;
    if (serviceOptions.isAuthorized) {
      try {
        if (!(await serviceOptions.isAuthorized())) return false;
      } catch {
        runWithHostTelemetry(
          serviceOptions.hostTelemetry,
          Effect.logWarning('Ephemeral fork service authorization check failed; access denied.'),
        );
        return false;
      }
    }
    if (forkCheck) {
      try {
        if (!(await forkCheck())) return false;
      } catch {
        runWithHostTelemetry(
          serviceOptions.hostTelemetry,
          Effect.logWarning('Ephemeral fork per-fork authorization check failed; access denied.'),
        );
        return false;
      }
    }
    return true;
  };

  return {
    async open(options: EphemeralForkOptions = {}): Promise<EphemeralFork> {
      if (closed) throw new Error('Ephemeral fork service is closed');
      if (!(await isServiceAuthorized(options.isAuthorized))) {
        throw new Error('Ephemeral fork authority is not active');
      }

      const forkAt: ParentContextCursor = options.forkAt ?? (await latestEntryId(runtime.lane));
      const parentView = await runtime.lane.context(BACKGROUND_CONTEXT, forkAt > 0 ? { at: forkAt } : undefined);

      const resolvedModel = await resolveParentModel(runtime, options.model);
      const explicitThinking = toThinkingLevel(options.thinkingLevel);
      const thinkingLevel = explicitThinking ?? resolvedModel.thinkingLevel;

      const models = await serviceOptions.models();
      const targetModel = lookupModel(models, resolvedModel.provider, resolvedModel.modelId);
      if (options.model && !targetModel) {
        throw new Error(`Ephemeral fork model is unavailable: ${resolvedModel.provider}/${resolvedModel.modelId}`);
      }

      const systemPromptPrefix = options.systemPrompt ?? extractSystemPromptPrefix(parentView.messages);
      const seedEntries = collectSeedableEntries(parentView);
      const seedMessages = seedEntries.flatMap((entry) => entry.model);

      const storage = new MemoryStorage();
      const registry = createRegistry();
      const combinedAuthorize = () => isServiceAuthorized(options.isAuthorized);
      const resolvedTools = serviceOptions.tools
        ? serviceOptions.tools(options.allowedMembers, options.discoverForkReads)
        : (options.tools ?? []);
      const tools = resolvedTools.map((tool) => wrapTool(tool, options.beforeTool, combinedAuthorize));

      registry.install({
        name: EPHEMERAL_FORK_EXTENSION,
        sections:
          systemPromptPrefix.length > 0
            ? [
                {
                  key: EPHEMERAL_FORK_PROMPT_SECTION,
                  tag: false,
                  render: () => systemPromptPrefix,
                },
              ]
            : [],
        tools,
      });

      const effectiveMaxTurns = Math.max(1, Math.floor(options.maxTurns ?? DEFAULT_EPHEMERAL_FORK_MAX_TURNS));
      const requestedTimeout = options.timeoutMs;
      const effectiveTimeoutMs =
        serviceOptions.maxTimeoutMs !== undefined && requestedTimeout !== undefined
          ? Math.min(requestedTimeout, serviceOptions.maxTimeoutMs)
          : (requestedTimeout ?? serviceOptions.maxTimeoutMs);

      const evaluationCorrelationId = extractEvaluationCorrelationId(options.metadata);
      const opaqueEvaluationId =
        evaluationCorrelationId === undefined ? undefined : hashIdentifier(evaluationCorrelationId);
      let usageCallCount = 0;

      let aggregateUsage: EphemeralForkUsage | undefined;
      const accumulateUsage = (usage: Usage): EphemeralForkUsage | undefined => {
        const sanitized = sanitizeEphemeralForkUsage({
          inputTokens: usage.input,
          outputTokens: usage.output,
          cacheReadTokens: usage.cacheRead,
          cacheWriteTokens: usage.cacheWrite,
          totalTokens: usage.totalTokens,
          cost: usage.cost?.total,
        });
        aggregateUsage = addEphemeralForkUsage(aggregateUsage, sanitized);
        return sanitized;
      };

      const recordAuxiliaryUsage = async (usage: Usage, phase?: string): Promise<void> => {
        if (hasZeroUsage(usage)) return;
        const sanitized = accumulateUsage(usage);
        usageCallCount += 1;
        const callIndex = usageCallCount;
        const details: JsonObject = {
          source: 'ephemeral-fork',
          forkAt,
          ...(phase === undefined ? {} : { phase }),
          ...options.metadata,
          ...(opaqueEvaluationId === undefined ? {} : { 'wake.evaluation_id': opaqueEvaluationId }),
        };
        await runtime.recordUsage(usage, { details: details as JsonValue }).catch(() => undefined);
        if (serviceOptions.telemetry) {
          const requestId = hashIdentifier(
            (opaqueEvaluationId ?? 'fork') + ':' + String(forkAt) + ':' + (phase ?? 'turn') + ':' + String(callIndex),
          );
          const telemetryAttrs: PoTelemetryAttributes = {
            source: 'ephemeral-fork',
            ...(phase === undefined ? {} : { phase }),
            ...(opaqueEvaluationId === undefined ? {} : { 'wake.evaluation_id': opaqueEvaluationId }),
            'request.id': requestId,
            'po.turn.index': callIndex,
            'gen_ai.provider.name': resolvedModel.provider,
            'gen_ai.response.model': resolvedModel.modelId,
            ...toEphemeralForkUsageTelemetryAttributes(sanitized),
          };
          await Promise.resolve(serviceOptions.telemetry.recordEvent(EPHEMERAL_FORK_USAGE_EVENT, telemetryAttrs)).catch(
            () => undefined,
          );
        }
      };

      let providerTurnsUsed = 0;
      const privateModels = wrapPrivateModels(models, {
        maxTurns: effectiveMaxTurns,
        getTurnsUsed: () => providerTurnsUsed,
        onProviderTurn: () => {
          providerTurnsUsed++;
        },
        onCompactionUsage: (usage) => recordAuxiliaryUsage(usage, 'preflight-compaction'),
      });

      const privateHarness = await Harness.open(
        storage,
        {
          models: privateModels,
          registry,
          ...(serviceOptions.settings ? { settings: () => serviceOptions.settings!() } : {}),
        },
        BACKGROUND_CONTEXT,
      );

      let privateLane: Conversation;
      try {
        privateLane = await privateHarness.root(BACKGROUND_CONTEXT, {
          agent: {
            model: { provider: resolvedModel.provider, modelId: resolvedModel.modelId },
            maxTurns: effectiveMaxTurns,
            ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          },
        });

        // Seed only detached effective context; never copy pending submissions, tasks, or handles.
        if (seedEntries.length > 0) {
          await privateLane.commit(async (tx) => {
            for (const entry of seedEntries) {
              await tx.appendEntry(privateLane.id, { kind: entry.kind, model: entry.model });
            }
          }, BACKGROUND_CONTEXT);
        }

        // Preflight target model context window; compact only the private in-memory Harness if needed.
        const contextWindow =
          targetModel && typeof targetModel.contextWindow === 'number' && targetModel.contextWindow > 0
            ? targetModel.contextWindow
            : undefined;
        if (contextWindow !== undefined) {
          const estimated = estimateMessageTokens(seedMessages, systemPromptPrefix);
          const safeLimit = Math.floor(contextWindow * CONTEXT_HEADROOM_RATIO);
          if (estimated > safeLimit) {
            const preflightAbort = new AbortController();
            const preflightTimeoutMs = Math.max(1, Math.floor(effectiveTimeoutMs ?? DEFAULT_EPHEMERAL_FORK_TIMEOUT_MS));
            const onExternalAbort = () => {
              const reason = options.signal?.reason;
              const abortErr =
                reason instanceof Error
                  ? reason
                  : new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'Ephemeral fork aborted');
              abortErr.name = 'AbortError';
              preflightAbort.abort(abortErr);
              void privateLane.abort(BACKGROUND_CONTEXT).catch(() => undefined);
            };
            if (options.signal?.aborted) {
              onExternalAbort();
              throw preflightAbort.signal.reason;
            }
            options.signal?.addEventListener('abort', onExternalAbort, { once: true });
            const timer = setTimeout(() => {
              const timeoutErr = new Error('Ephemeral fork preflight compaction timed out');
              timeoutErr.name = 'TimeoutError';
              preflightAbort.abort(timeoutErr);
              void privateLane.abort(BACKGROUND_CONTEXT).catch(() => undefined);
            }, preflightTimeoutMs);

            try {
              const preflightCtx = withAbortSignal(preflightAbort.signal, BACKGROUND_CONTEXT);
              const compactTaskId = await privateLane.compact('[ephemeral-fork-preflight]', preflightCtx);
              const compacted = await privateHarness.waitForTask(compactTaskId, preflightCtx);
              if (preflightAbort.signal.aborted) {
                throw preflightAbort.signal.reason;
              }
              const outcome = compacted.state.outcome;
              if (outcome.status !== 'completed') {
                throw new Error('Ephemeral fork context failed preflight compaction');
              }
              const afterView = await privateLane.context(preflightCtx);
              const afterEstimated = estimateMessageTokens(afterView.messages, systemPromptPrefix);
              if (afterEstimated > contextWindow) {
                throw new Error('Ephemeral fork context does not fit within target model window');
              }
            } finally {
              clearTimeout(timer);
              options.signal?.removeEventListener('abort', onExternalAbort);
            }
          }
        }
      } catch (error) {
        await privateHarness.close(BACKGROUND_CONTEXT).catch(() => undefined);
        throw error;
      }

      const recordedUsageEntryIds = new Set<EntryId>();
      let usageFloor = await latestEntryId(privateLane);

      const recordNewUsage = async (): Promise<void> => {
        const entries = await collectEntriesAfter(privateLane, usageFloor, BACKGROUND_CONTEXT);
        for (const entry of entries) {
          if (entry.id > usageFloor) usageFloor = entry.id;
          if (recordedUsageEntryIds.has(entry.id)) continue;
          const modelMessages = entry.model ?? [];
          for (const message of modelMessages) {
            if (message.role !== 'assistant') continue;
            const assistant = message as AssistantMessage;
            if (hasZeroUsage(assistant.usage)) continue;
            recordedUsageEntryIds.add(entry.id);
            await recordAuxiliaryUsage(assistant.usage);
          }
        }
      };

      let privateClosed = false;
      const driver: EphemeralForkDriver = {
        async submit(text, mode, requestId): Promise<EntryId> {
          if (mode !== 'steer') {
            const remainingTurns = effectiveMaxTurns - providerTurnsUsed;
            if (remainingTurns <= 0) {
              throw new Error(`Ephemeral fork exceeded maxTurns (${effectiveMaxTurns})`);
            }
            await privateLane.configure({ maxTurns: remainingTurns }, BACKGROUND_CONTEXT);
          }
          const beforeId = await latestEntryId(privateLane);
          const submission = await privateLane.submit(
            {
              type: 'input',
              content: text,
              requestId,
              ...(mode === 'prompt' ? {} : { whenBusy: mode }),
            },
            BACKGROUND_CONTEXT,
          );
          if (mode === 'prompt') {
            const settled = await submission.wait(BACKGROUND_CONTEXT);
            await recordNewUsage();
            return settled.entry ?? beforeId;
          }
          // Return the entry watermark strictly before this followUp/steer is placed so its answer qualifies.
          return beforeId;
        },
        async waitForIdle(signal): Promise<void> {
          const ctx = signal ? withAbortSignal(signal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
          await privateLane.waitForIdle(ctx);
          await recordNewUsage();
        },
        async activity(): Promise<ForkLaneActivity> {
          return privateLane.commit(async (tx) => {
            const live = await tx.doc(LiveDoc, privateLane.id);
            const inbox = await tx.doc(InboxDoc, privateLane.id);
            return {
              isIdle: live.run === undefined,
              hasPendingMessages: (inbox.items?.length ?? 0) > 0,
            };
          }, BACKGROUND_CONTEXT);
        },
        async readAssistantMessagesAfter(afterEntryId): Promise<readonly ForkObservedAssistant[]> {
          const collected: ForkObservedAssistant[] = [];
          const entries = await collectEntriesAfter(privateLane, afterEntryId, BACKGROUND_CONTEXT);
          for (const entry of entries) {
            for (const message of entry.model ?? []) {
              if (message.role !== 'assistant') continue;
              const assistant = message as AssistantMessage;
              collected.push({
                entryId: entry.id,
                text: extractTextFromContent(assistant.content),
                stopReason: assistant.stopReason,
                ...(typeof assistant.errorMessage === 'string' ? { errorMessage: assistant.errorMessage } : {}),
                hasToolCalls: hasToolCalls(assistant),
              });
            }
          }
          return collected;
        },
        usage(): EphemeralForkUsage | undefined {
          return aggregateUsage;
        },
        async abort(): Promise<void> {
          if (privateClosed) return;
          await privateLane.abort(BACKGROUND_CONTEXT).catch(() => undefined);
        },
        async dispose(): Promise<void> {
          if (privateClosed) return;
          privateClosed = true;
          await recordNewUsage().catch(() => undefined);
          await privateHarness.close(BACKGROUND_CONTEXT).catch(() => undefined);
        },
      };

      const fork = createEphemeralFork({
        ...(serviceOptions.hostTelemetry ? { hostTelemetry: serviceOptions.hostTelemetry } : {}),
        forkAt,
        driver,
        ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
        ...(effectiveTimeoutMs === undefined ? {} : { timeoutMs: effectiveTimeoutMs }),
        ...(options.maxIdleContinuations === undefined ? {} : { maxIdleContinuations: options.maxIdleContinuations }),
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        isAuthorized: combinedAuthorize,
        ...(serviceOptions.now === undefined ? {} : { now: serviceOptions.now }),
        onDispose: () => {
          activeForks.delete(fork);
        },
      });
      activeForks.add(fork);
      return fork;
    },
    async close(): Promise<void> {
      closed = true;
      const pending = Array.from(activeForks);
      await Promise.allSettled(
        pending.map(async (fork) => {
          await fork.abort().catch(() => undefined);
          await fork.dispose().catch(() => undefined);
        }),
      );
      activeForks.clear();
    },
  };
}
