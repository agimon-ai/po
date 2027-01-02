/*
 * Adapted from pi-cache-optimizer 2.8.16, https://github.com/jiangge/pi-cache-optimizer
 * Reachable cache statistics and diagnostics only. Native lifecycle is owned by Po.
 * MIT License
 *
 * Copyright (c) 2026 freescheme
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 */
import type { PoHeadlessExecutionContext, PoHeadlessHook, PoHeadlessModelMetadata } from '@agimon-ai/po-core/headless';
import { formatMessage } from '@agimon-ai/po-core/locale';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, Context, Deferred, Effect, Exit, Fiber, Logger, type Path, Scope } from 'effect';

import { OptimizerStorageError } from '../../dataTypes/cacheErrors';
import { createOptimizerSupport, type FooterReader } from '../optimizerSupport';
import type { CacheModel, CacheStats, PersistedRoutedModelRef, PersistedStatsShardV7 } from '../optimizerSupport/type';
import { cacheProcessIdentity } from './sync';

const STATUS_KEY = 'pi-cache-stats';
const PERSIST_DEBOUNCE_MS = 2000;
const MAX_RECENT_SAMPLES = 50;

function asModel(model: PoHeadlessModelMetadata | undefined): CacheModel | undefined {
  return model
    ? { ...model, api: model.api ?? '', name: model.name ?? model.id, baseUrl: model.baseUrl ?? '' }
    : undefined;
}

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
const formatFallback: Translate = (_key, fallback, vars) => formatMessage(fallback, vars);

/** One native session owner. Only V7 counters, never payloads or credentials, reach disk. */
export const createNativeOptimizer = Effect.fnUntraced(function* (
  invocation: PoInvocation['Service'],
  initial: PoHeadlessExecutionContext,
  fs: FileSystem,
  stateDir: string,
  path: Pick<Path.Path, 'join' | 'sep' | 'dirname'>,
  homeDirectory: string,
  /** Called as each hook is admitted, while that hook's request can still borrow host services. */
  translator: () => Translate = () => formatFallback,
  workspaceReader?: FooterReader,
) {
  const loggers = new Set(yield* Logger.CurrentLoggers);
  loggers.delete(Logger.defaultLogger);
  const runLog = Effect.runSyncWith(Context.add(yield* Effect.context<never>(), Logger.CurrentLoggers, loggers));
  const warn = (message: string, error?: unknown) =>
    runLog(Effect.logWarning(message, ...(error === undefined ? [] : [error])));
  const support = createOptimizerSupport(
    stateDir,
    initial.environment,
    fs,
    path,
    homeDirectory,
    initial.configRoot ?? initial.repoRoot,
    warn,
    workspaceReader,
  );
  // Admit synchronously so scope closure cannot overtake an already submitted hook.
  const workers = yield* Scope.make();
  const startWorker = Effect.runSyncWith(yield* Effect.context<never>());
  const queue: Effect.Effect<void>[] = [];
  let draining = false;
  const drain = Effect.gen(function* () {
    while (queue.length) yield* Effect.exit(queue.shift()!);
  });
  function startDrain() {
    if (draining || !queue.length) return;
    draining = true;
    startWorker(Effect.forkIn(drain, workers)).addObserver(() => {
      // An enqueue can race the empty check while the last fiber is exiting.
      draining = false;
      startDrain();
    });
  }
  function submit(job: Effect.Effect<void>) {
    queue.push(job);
    startDrain();
  }
  const finished = Deferred.makeUnsafe<void, OptimizerStorageError>();
  let t = formatFallback;
  let closing = false;
  function enqueue(job: Effect.Effect<void, OptimizerStorageError>) {
    if (closing) return run(Effect.void);
    const result = Deferred.makeUnsafe<void, OptimizerStorageError>();
    // The drain keeps the first hook's async context, whose request may end before this job's turn.
    const translate = translator();
    const translated = Effect.suspend(() => {
      t = translate;
      return job;
    });
    submit(Effect.asVoid(Deferred.complete(result, translated)));
    return run(Deferred.await(result));
  }
  async function run(job: Effect.Effect<void, OptimizerStorageError>) {
    const exit = await invocation.runExit(job);
    if (Exit.isFailure(exit)) {
      const failure = Cause.squash(exit.cause);
      throw failure instanceof OptimizerStorageError ? failure.cause : failure;
    }
  }
  function storage<A>(operation: () => Promise<A>) {
    return Effect.tryPromise({
      try: operation,
      catch: (cause) => new OptimizerStorageError({ cause }),
    });
  }
  const instanceId = crypto.randomUUID();
  const instanceStartedAt = Date.now();
  const sessionHash = support.hashSessionId(initial.sessionId);
  const shardPath = path.join(support.SHARD_FILES_DIR, `${instanceId}.json`);
  let currentGlobalEpoch = support.initialEpoch('global');
  const modelEpochs = new Map<string, string>();
  const models = new Map<string, CacheModel>();
  let processStats: Record<string, CacheStats> = {};
  let bySession: Record<string, CacheStats> = {};
  let totals: Record<string, CacheStats> = {};
  let lastRoutedModel: PersistedRoutedModelRef | undefined;
  let lastStatus: string | undefined;
  let shardCreatedAt = Date.now();
  let persistTimer: Fiber.Fiber<void> | undefined;
  let started = false;
  let closed = false;
  let persistenceWarningShown = false;
  const warnedModels = new Set<string>();
  const warnedErrors = new Set<string>();
  const recentSamples = new Map<
    string,
    {
      timestamp: number;
      hit: boolean;
      cachedInputTokens: number;
      cacheWriteInputTokens: number;
      totalInputTokens: number;
      missingUsageFields: boolean;
    }[]
  >();

  const notify = (context: PoHeadlessExecutionContext, body: string): void => {
    void context.client.notify({ body, level: 'warning' });
  };

  function buildShard(state: 'active' | 'closed' = 'active'): PersistedStatsShardV7 {
    const entries: PersistedStatsShardV7['models'] = {};
    for (const [key, stats] of Object.entries(processStats)) {
      const model = models.get(key);
      if (!model) continue;
      entries[key] = {
        modelEpoch: modelEpochs.get(key) ?? support.initialEpoch(`model:${key}`),
        provider: model.provider,
        modelId: model.id,
        modelName: model.name,
        ...(model.api ? { api: model.api } : {}),
        stats: support.cloneCacheStats(stats),
      };
    }
    const now = Date.now();
    return {
      version: 7,
      kind: 'pi-cache-optimizer-shard',
      instanceId,
      sessionHash,
      process: { ...cacheProcessIdentity(), instanceStartedAt },
      lifecycle: { state, createdAt: shardCreatedAt, updatedAt: now, ...(state === 'closed' ? { closedAt: now } : {}) },
      day: support.currentLocalDay(),
      globalEpoch: currentGlobalEpoch,
      models: entries,
      ...(lastRoutedModel ? { lastRoutedModel: { ...lastRoutedModel } } : {}),
    };
  }

  type StartupTiming = {
    enumerate_ms: number;
    stat_ms: number;
    read_parse_ms: number;
    aggregate_ms: number;
    publish_ms: number;
  };
  const refresh = Effect.fnUntraced(function* (timing?: StartupTiming) {
    // Only the total footer needs sibling counters. Keep every instance of this session for routing and reloads.
    const total = support.footerStatsMode() === 'total';
    const shards = (yield* storage(() => support.readValidStatsShardsV7(undefined, timing, true))).filter(
      (shard) => shard.instanceId !== instanceId && (total || shard.sessionHash === sessionHash),
    );
    const aggregateStart = timing ? Date.now() : 0;
    if (started) shards.push(buildShard());
    // Apply the same epoch snapshot to totals and local counters. Never share it across events.
    const {
      aggregate,
      globalEpoch: epoch,
      modelEpochs: epochs,
    } = yield* storage(() => support.readStatsSnapshot(shards));
    if (epoch !== currentGlobalEpoch) {
      currentGlobalEpoch = epoch;
      processStats = {};
      modelEpochs.clear();
      models.clear();
      lastRoutedModel = undefined;
    } else {
      for (const key of Object.keys(processStats)) {
        const latest = epochs.get(key) ?? (yield* storage(() => support.readModelStatsEpoch(key)));
        if ((modelEpochs.get(key) ?? support.initialEpoch(`model:${key}`)) === latest) continue;
        delete processStats[key];
        modelEpochs.set(key, latest);
        models.delete(key);
      }
    }
    bySession = {};
    for (const [key, value] of Object.entries(aggregate.bySession[sessionHash] ?? {}))
      bySession[`${sessionHash}:${key}`] = value;
    totals = aggregate.totalsByModel;
    lastRoutedModel = aggregate.lastRoutedModelBySession[sessionHash];
    lastStatus = undefined;
    if (timing) timing.aggregate_ms += Math.max(0, Date.now() - aggregateStart);
  });

  const persist = Effect.fnUntraced(function* (
    context: PoHeadlessExecutionContext,
    state: 'active' | 'closed' = 'active',
  ) {
    const result = yield* Effect.exit(storage(() => support.writeStatsShardV7(shardPath, buildShard(state))));
    if (Exit.isFailure(result)) {
      const error = Cause.squash(result.cause);
      yield* Effect.logWarning(`${support.LOG_PREFIX}: failed to persist cache stats shard`, { error });
      if (!persistenceWarningShown) {
        persistenceWarningShown = true;
        notify(
          context,
          `${support.LOG_PREFIX}: failed to persist footer stats; using in-memory stats for this process.`,
        );
      }
    }
  });

  const flush = Effect.fnUntraced(function* (
    context: PoHeadlessExecutionContext,
    state: 'active' | 'closed' = 'active',
  ) {
    if (persistTimer) yield* Fiber.interrupt(persistTimer);
    persistTimer = undefined;
    yield* refresh();
    yield* persist(context, state);
    // The closed session has no footer to refresh after its final durable write.
    if (state !== 'closed') yield* refresh();
  });

  const schedulePersist = Effect.fnUntraced(function* (context: PoHeadlessExecutionContext) {
    if (persistTimer) yield* Fiber.interrupt(persistTimer);
    persistTimer = yield* Effect.forkIn(
      Effect.gen(function* () {
        yield* Effect.sleep(PERSIST_DEBOUNCE_MS);
        persistTimer = undefined;
        if (!closing)
          submit(
            Effect.gen(function* () {
              yield* persist(context);
              yield* refresh();
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => notify(context, 'Cache stats refresh failed: ' + String(Cause.squash(cause)))),
              ),
            ),
          );
      }),
      workers,
      { startImmediately: true },
    );
  });

  const rollover = Effect.fnUntraced(function* (context: PoHeadlessExecutionContext) {
    const day = support.currentLocalDay();
    let changed = false;
    for (const key of Object.keys(processStats)) {
      if (processStats[key]?.day !== day) {
        processStats[key] = support.emptyCacheStats(day);
        changed = true;
      }
    }
    if (changed) {
      shardCreatedAt = Date.now();
      lastStatus = undefined;
      yield* flush(context);
    }
  });

  function selectedModel(context: PoHeadlessExecutionContext): CacheModel | undefined {
    const selected = asModel(context.model);
    if (selected?.api === 'pi-virtual' && lastRoutedModel) {
      const physical = models.get(support.modelKey(lastRoutedModel)) ?? {
        ...lastRoutedModel,
        name: lastRoutedModel.name ?? lastRoutedModel.id,
        api: '',
        baseUrl: '',
      };
      return support.resolvePhysicalModel(physical, asModel(context.getModel?.(physical.provider, physical.id)));
    }
    return selected;
  }

  const publish = Effect.fnUntraced(function* (context: PoHeadlessExecutionContext, model = selectedModel(context)) {
    yield* rollover(context);
    const adapter = support.selectAdapterForModel(model);
    const mode = support.footerStatsMode();
    let status: string | undefined;
    if (adapter && model) {
      const stats = support.selectFooterStatsForModel(mode, sessionHash, bySession, totals, model, processStats);
      status = support.formatCacheStats(adapter, stats ?? support.emptyCacheStats(), t);
      if (support.buildFixSuggestion(model)) status += ' ⚠️ compat';
    } else if (context.model?.api === 'pi-virtual' || context.model?.provider === 'router') {
      if (lastStatus !== undefined) return;
      const entry =
        support.buildExactRouterStatusEntry(sessionHash, bySession, lastRoutedModel, totals, mode, processStats) ??
        support.findBestRouterModelStats(mode, sessionHash, bySession, totals, processStats);
      if (entry) status = support.formatCacheStats(entry.adapter, entry.stats, t);
    }
    status = support.prefixFooterStatus(status);
    if (status === lastStatus) return;
    lastStatus = status;
    context.client.setStatus(STATUS_KEY, status);
  });

  function diagnose(message: unknown, model: CacheModel | undefined, context: PoHeadlessExecutionContext): void {
    if (!model) return;
    const key = support.modelKey(model);
    const observations: [string, boolean, string][] = [
      [
        'reasoning',
        support.hasReasoningProtocolRejectionErrorMessage(message) &&
          support.isReasoningProtocolRejectionForModel(message, model),
        `${key} returned a reasoning-protocol rejection. Review model-scoped thinkingFormat and supportsReasoningEffort compat. No configuration was changed automatically.`,
      ],
      [
        'key',
        support.hasPromptCacheKeyUnsupportedErrorMessage(message) &&
          support.isPromptCacheKeyUnsupportedApplicable(model),
        `${key} rejected prompt_cache_key. Review a precise model-scoped repair. No configuration was changed automatically.`,
      ],
      [
        'retention',
        support.hasPromptCacheRetentionUnsupportedErrorMessage(message) &&
          support.isExplicitPromptCacheRetentionUnsupportedApplicable(model),
        `${key} rejected prompt_cache_retention. ${support.getPromptCacheRetentionUnsupportedHint()}`,
      ],
      [
        'ttl',
        support.hasAnthropicCacheTtlOrderError(message) && model.api === 'anthropic-messages',
        `${key} returned an Anthropic cache-control TTL ordering error. Review model-level supportsLongCacheRetention: false. No configuration was changed automatically.`,
      ],
    ];
    for (const [kind, applicable, text] of observations) {
      const observationKey = `${kind}:${key}`;
      if (!applicable || warnedErrors.has(observationKey)) continue;
      warnedErrors.add(observationKey);
      notify(context, `⚠️ ${support.LOG_PREFIX}: ${text}`);
    }
  }

  const observe = Effect.fnUntraced(function* (message: unknown, context: PoHeadlessExecutionContext) {
    const record = typeof message === 'object' && message !== null ? (message as Record<string, unknown>) : {};
    const active = asModel(context.model);
    // Native virtual messages carry the dispatched catalog id in model. responseModel
    // may be an echoed alias that the registry does not know.
    const nativeVirtual = active?.api === 'pi-virtual';
    const identity = support.modelFromAssistantMessage(
      nativeVirtual ? { ...record, responseModel: record.model ?? record.responseModel } : message,
      active,
    );
    const registered = identity && asModel(context.getModel?.(identity.provider, identity.id));
    let model = nativeVirtual && identity ? support.resolvePhysicalModel(identity, registered) : registered || identity;
    diagnose(message, model, context);
    if (record.stopReason === 'error' || record.stopReason === 'aborted') return;
    model = support.consolidateDirectProviderStatsModel(model, active);
    const adapter =
      (nativeVirtual && model ? support.selectAdapterForModel(model) : undefined) ??
      support.selectAdapterForAssistantMessage(message, model ?? active);
    if (!adapter) return;
    const usage = adapter.normalizeUsage(message);
    let routeChanged = false;
    if (model && (active?.api === 'pi-virtual' || active?.provider === 'router')) {
      const next = { provider: model.provider, id: model.id, name: model.name };
      routeChanged = JSON.stringify(lastRoutedModel) !== JSON.stringify(next);
      lastRoutedModel = next;
    }
    if (model) {
      const key = support.modelKey(model);
      const samples = recentSamples.get(key) ?? [];
      samples.push({
        timestamp: Date.now(),
        hit: (usage?.cacheRead ?? 0) > 0,
        cachedInputTokens: usage?.cacheRead ?? 0,
        cacheWriteInputTokens: usage?.cacheWrite ?? 0,
        totalInputTokens: usage?.totalInput ?? 0,
        missingUsageFields:
          !usage ||
          (usage.cacheRead === 0 && usage.cacheWrite === 0 && usage.totalInput === 0) ||
          support.hasMissingUsageFields(message, adapter),
      });
      if (samples.length > MAX_RECENT_SAMPLES) samples.splice(0, samples.length - MAX_RECENT_SAMPLES);
      recentSamples.set(key, samples);
    }
    if (!usage) {
      if (routeChanged) yield* schedulePersist(context);
      return;
    }
    yield* rollover(context);
    if (model) {
      const key = support.modelKey(model);
      const globalEpoch = yield* storage(() => support.readGlobalStatsEpoch());
      const modelEpoch = yield* storage(() => support.readModelStatsEpoch(key));
      if (globalEpoch !== currentGlobalEpoch) {
        currentGlobalEpoch = globalEpoch;
        processStats = {};
        modelEpochs.clear();
      }
      if (modelEpochs.get(key) !== modelEpoch) {
        delete processStats[key];
        modelEpochs.set(key, modelEpoch);
      }
      models.set(key, model);
      support.addUsageToCacheStats((processStats[key] ??= support.emptyCacheStats()), usage);
    }
    yield* schedulePersist(context);
    yield* refresh();
    yield* publish(context, model);
  });

  const shutdown = Effect.fnUntraced(function* (context: PoHeadlessExecutionContext) {
    closed = true;
    yield* Effect.ensuring(
      started ? flush(context, 'closed') : Effect.void,
      Effect.sync(() => context.client.setStatus(STATUS_KEY, undefined)),
    );
  });

  function close(context: PoHeadlessExecutionContext) {
    if (!closing) {
      closing = true;
      submit(Effect.asVoid(Deferred.complete(finished, shutdown(context))));
    }
    return Deferred.await(finished);
  }
  // Keep the worker scope open through the final FIFO flush, including scope-only disposal.
  yield* Effect.addFinalizer(() => Effect.ensuring(Effect.orDie(close(initial)), Scope.close(workers, Exit.void)));

  const hooks: PoHeadlessHook[] = [
    {
      event: 'session_start',
      handle: (_event, context) =>
        enqueue(
          Effect.gen(function* () {
            if (started || closed) return;
            started = true;
            yield* storage(() => support.refreshFileConfig());
            currentGlobalEpoch = yield* storage(() => support.readGlobalStatsEpoch());
            yield* storage(() => support.removeLegacyStatsFiles());
            const timing = { enumerate_ms: 0, stat_ms: 0, read_parse_ms: 0, aggregate_ms: 0, publish_ms: 0 };
            // Restore before persisting. Validate the sibling snapshot before our own atomic
            // rename changes the directory stamp. Never reuse it across events.
            const before = yield* storage(() => support.shardDirectoryStamp(timing));
            const epoch = currentGlobalEpoch;
            yield* refresh(timing);
            yield* storage(() => support.maybeCleanupStatsShardsV7(undefined, timing));
            const after = yield* storage(() => support.shardDirectoryStamp(timing));
            yield* persist(context);
            const latest = yield* storage(() => support.readGlobalStatsEpoch());
            if (
              before === undefined ||
              before !== after ||
              epoch !== currentGlobalEpoch ||
              latest !== currentGlobalEpoch
            ) {
              support.footerReader.invalidate();
              yield* refresh(timing);
            }
            const publishStart = Date.now();
            yield* publish(context);
            timing.publish_ms = Math.max(0, Date.now() - publishStart);
            yield* Effect.logDebug('po_cache.startup').pipe(
              Effect.annotateLogs({ session_id: context.sessionId, ...timing }),
              Effect.catchCause(() => Effect.void),
            );
          }),
        ),
    },
    {
      event: 'tool_execution_end',
      handle: (event, context) =>
        enqueue(
          Effect.gen(function* () {
            if (typeof event.parentToolCallId === 'string' && event.parentToolCallId.trim()) return;
            if (started && !closed) {
              yield* storage(() => support.refreshFileConfig());
              yield* refresh();
              yield* publish(context);
            }
          }),
        ),
    },
    {
      event: 'agent_settled',
      handle: (_event, context) =>
        enqueue(
          Effect.gen(function* () {
            if (started && !closed) {
              yield* storage(() => support.refreshFileConfig());
              yield* refresh();
              yield* publish(context);
            }
          }),
        ),
    },
    {
      event: 'model_select',
      handle: (_event, context) =>
        enqueue(
          Effect.gen(function* () {
            if (!started || closed) return;
            yield* storage(() => support.refreshFileConfig());
            const model = selectedModel(context);
            support.notifyCacheCompatIfNeeded(model, (text) => notify(context, text), warnedModels);
            yield* refresh();
            yield* publish(context, model);
          }),
        ),
    },
    {
      event: 'message_end',
      handle: (event, context) =>
        enqueue(
          Effect.gen(function* () {
            if (!started || closed) return;
            yield* storage(() => support.refreshFileConfig());
            yield* observe(event.message, context);
          }),
        ),
    },
    { event: 'session_shutdown', handle: (_event, context) => run(close(context)) },
  ];
  return {
    hooks,
    dispose: () => run(close(initial)),
    snapshot: () => ({ sessionHash, processStats, bySession, totals, recentSamples }),
  };
});
