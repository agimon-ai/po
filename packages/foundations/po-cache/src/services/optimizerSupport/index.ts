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
import { formatMessage } from '@agimon-ai/po-core/locale';
import {
  BACKGROUND_CONTEXT,
  createSerialRunner,
  type FileSystem,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Console, Context, Effect, type Path, References } from 'effect';

import { isProcessAlive } from '../nativeOptimizer/sync';
import type {
  MutableEnv,
  ModelIdentity,
  UnknownRecord,
  CacheProviderId,
  FooterStatsMode,
  FooterStatsModeSource,
  PersistedCacheOptimizerFeature,
  PersistedCacheOptimizerConfigV3,
  PersistedCacheOptimizerConfig,
  CacheCompat,
  CacheStats,
  PersistedRoutedModelRef,
  UsageSnapshot,
  PersistedStatsShardV7,
  ShardAggregate,
  CacheProviderAdapter,
  ModelsConfigCache,
  CompatAdvicePlacement,
  FixSuggestion,
  CacheModel,
} from './type';

/** One directory entry as the injected file system reports it, without following symbolic links. */
type DirectoryEntry = { name: string; kind: 'file' | 'directory' | 'symlink'; mtimeMs: number };

type CachedShard = { mtimeMs: number; shard: PersistedStatsShardV7 | undefined };
type ShardReads = {
  directory: string;
  parsed: Map<string, CachedShard>;
  pending?: Promise<PersistedStatsShardV7[]>;
};

type ShardTiming = { enumerate_ms: number; stat_ms: number; read_parse_ms: number };
export interface FooterReader {
  key: string;
  read(timing?: ShardTiming): Promise<PersistedStatsShardV7[]>;
  invalidate(path?: string): void;
  currentDay?(path: string, mtimeMs: number): string | undefined;
}

// Directory pages include metadata. Only explicit maintenance fileInfo calls are separate stats.
async function timedShardIO<A>(timing: ShardTiming | undefined, step: keyof ShardTiming, work: () => Promise<A>) {
  if (!timing) return work();
  const start = Date.now();
  try {
    return await work();
  } finally {
    timing[step] += Math.max(0, Date.now() - start);
  }
}

/**
 * Optimizer state under `STATE_DIR`, read and written through the injected file system. Synchronous
 * readers (`getCompat`, `footerStatsMode`) use the files as of the last `refreshFileConfig()`.
 */
export function createOptimizerSupport(
  STATE_DIR: string,
  environment: Readonly<Record<string, string | undefined>>,
  fs: FileSystem,
  paths: Pick<Path.Path, 'join' | 'sep' | 'dirname'>,
  homeDirectory: string,
  workspaceRoot = STATE_DIR,
  warn?: (message: string, error?: unknown) => void,
  workspaceReader?: FooterReader,
) {
  const scopes = new Map<string, ShardReads>();
  const emitWarn =
    warn ??
    ((message: string, error?: unknown) =>
      Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
        Console.warn(message, ...(error === undefined ? [] : [error])),
      ));
  const { join, sep } = paths;
  const io = BACKGROUND_CONTEXT;
  const MODELS_JSON_PATH = join(STATE_DIR, 'models.json');
  function isVirtualRoutingModel(model: CacheModel | undefined): boolean {
    return !!model && (isNativeVirtualModel(model) || model.provider.toLowerCase() === 'router');
  }
  const ROUTED_FALLBACK_MODEL_SYMBOL = Symbol('pi-cache-optimizer.routed-fallback-model');

  const LOG_PREFIX = 'pi-cache-optimizer';

  const STATE_FILE_PATH = join(STATE_DIR, 'pi-cache-optimizer-stats.json');

  const LEGACY_STATE_FILE_PATH = join(STATE_DIR, 'deepseek-cache-optimizer-stats.json');

  const SHARD_STATE_DIR = join(STATE_DIR, 'pi-cache-optimizer-stats.d');

  const SHARD_FILES_DIR = join(SHARD_STATE_DIR, 'shards');

  const SHARD_EPOCH_DIR = join(SHARD_STATE_DIR, 'epochs');

  const SHARD_MODEL_EPOCH_DIR = join(SHARD_EPOCH_DIR, 'models');

  const SHARD_MAINTENANCE_DIR = join(SHARD_STATE_DIR, 'maintenance');

  const SHARD_GLOBAL_EPOCH_PATH = join(SHARD_EPOCH_DIR, 'global.json');

  const SHARD_CLEANUP_LOCK_PATH = join(SHARD_MAINTENANCE_DIR, 'cleanup.lock');

  const SHARD_CLEANUP_MARKER_PATH = join(SHARD_MAINTENANCE_DIR, 'last-cleanup');

  const CONFIG_FILE_PATH = join(STATE_DIR, 'pi-cache-optimizer-config.json');

  const SHARD_RETENTION_MS = 48 * 60 * 60 * 1000;

  const SHARD_TEMP_RETENTION_MS = 24 * 60 * 60 * 1000;

  const SHARD_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;

  const SHARD_CLEANUP_LOCK_STALE_MS = 60 * 60 * 1000;

  const FOOTER_MODE_ENV = 'PI_CACHE_OPTIMIZER_FOOTER_MODE';

  const PI_VIRTUAL_MODEL_API = 'pi-virtual';

  const ASSISTANT_MESSAGE_MODEL_TOKEN_KEYS = ['model', 'name'];

  const OPENAI_REASONING_MODEL_PATTERN = /(^|[/\s:_-])o[1345]($|[-_.:/\s])/;

  const XAI_MODEL_PATTERN = /(^|[/\s:_-])xai($|[-_.:/\s])/;

  const MIMO_MODEL_PATTERN = /(^|[/\s:_-])mi-?mo($|[-_.:/\s])/i;

  const PPLX_MODEL_PATTERN = /(^|[/\s:_-])pplx($|[-_.:/\s])/i;

  const NOVA_MODEL_PATTERN = /(^|[/\s:_-])nova($|[-_.:/\s])/i;

  const MPT_MODEL_PATTERN = /(^|[/\s:_-])mpt($|[-_.:/\s])/i;

  const ALEPH_MODEL_PATTERN = /(^|[/\s:_-])aleph($|[-_.:/\s])/i;

  const ARCTIC_MODEL_PATTERN = /(^|[/\s:_-])arctic($|[-_.:/\s])/i;

  const AYA_MODEL_PATTERN = /(^|[/\s:_-])aya($|[-_.:/\s])/i;

  const ORION_MODEL_PATTERN = /(^|[/\s:_-])orion($|[-_.:/\s])/i;

  function hashSessionId(sessionId: string): string {
    return sha256(sessionId).slice(0, 16);
  }

  function firstNonEmptyString(...values: unknown[]): string | undefined {
    for (const value of values) {
      if (isNonEmptyString(value)) return value.trim();
    }
    return undefined;
  }

  function isRoutedFallbackModel(model: CacheModel | undefined): boolean {
    return !!model && (model as CacheModel & Record<symbol, unknown>)[ROUTED_FALLBACK_MODEL_SYMBOL] === true;
  }

  function isNativeVirtualModel(model: { api?: unknown } | undefined): boolean {
    return model?.api === PI_VIRTUAL_MODEL_API;
  }

  function makeSessionModelKey(sessionHash: string, provider: string, id: string): string {
    return `${sessionHash}:${provider}/${id}`;
  }

  function asRecord(value: unknown): UnknownRecord | undefined {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
    return value as UnknownRecord;
  }

  function lower(value: unknown): string {
    return typeof value === 'string' ? value.toLowerCase() : '';
  }

  function getNumber(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
  }

  function getNonNegativeNumber(record: UnknownRecord, key: string): number | undefined {
    const value = getNumber(record[key]);
    return value !== undefined && value >= 0 ? value : undefined;
  }

  const NESTED_COMPAT_KEYS = [
    'openRouterRouting',
    'vercelGatewayRouting',
    'chatTemplateKwargs',
    'chatTemplateArgs',
  ] as const;

  function findLastExactModelDefinition(models: unknown[] | undefined, modelId: string): UnknownRecord | undefined {
    if (!models) return undefined;
    // Pi's provider composer processes definitions in array order. If a malformed
    // or hand-edited config repeats an id, the last definition replaces earlier
    // definitions, so effective resolution must use the same deterministic rule.
    for (let index = models.length - 1; index >= 0; index--) {
      const candidate = asRecord(models[index]);
      if (candidate?.id === modelId) return candidate;
    }
    return undefined;
  }

  function mergeCacheCompat(...sources: Array<UnknownRecord | undefined>): CacheCompat {
    const merged: CacheCompat = {};
    for (const source of sources) {
      if (!source) continue;
      const previousNested = Object.fromEntries(
        NESTED_COMPAT_KEYS.map((key) => [key, asRecord(merged[key])]),
      ) as Partial<Record<(typeof NESTED_COMPAT_KEYS)[number], UnknownRecord | undefined>>;
      Object.assign(merged, source);
      for (const key of NESTED_COMPAT_KEYS) {
        const baseValue = previousNested[key];
        const overrideValue = asRecord(source[key]);
        if (baseValue || overrideValue) {
          merged[key] = { ...baseValue, ...overrideValue };
        }
      }
    }
    return merged;
  }

  function getEffectiveCompatSources(
    model: CacheModel,
    config: unknown,
  ): Array<{ source: 'provider' | 'model' | 'runtime' | 'modelOverride'; compat: UnknownRecord }> {
    const root = asRecord(config);
    const providers = asRecord(root?.providers);
    const provider = asRecord(providers?.[model.provider]);
    const providerCompat = asRecord(provider?.compat);
    const customModel = findLastExactModelDefinition(
      Array.isArray(provider?.models) ? provider.models : undefined,
      model.id,
    );
    const customModelCompat = asRecord(asRecord(customModel)?.compat);
    const runtimeCompat = asRecord(model.compat);
    const modelOverride = asRecord(asRecord(provider?.modelOverrides)?.[model.id]);
    const modelOverrideCompat = asRecord(modelOverride?.compat);

    return [
      ...(providerCompat ? [{ source: 'provider' as const, compat: providerCompat }] : []),
      ...(customModelCompat ? [{ source: 'model' as const, compat: customModelCompat }] : []),
      ...(runtimeCompat ? [{ source: 'runtime' as const, compat: runtimeCompat }] : []),
      ...(modelOverrideCompat ? [{ source: 'modelOverride' as const, compat: modelOverrideCompat }] : []),
    ];
  }

  function resolveEffectiveCompatFromConfig(model: CacheModel, config: unknown): CacheCompat {
    // Pi's effective precedence is provider → models[] → runtime model →
    // modelOverrides. The runtime layer is intentionally included between the
    // config model and modelOverride: extension providers can replace the model
    // object after lower config layers were applied, while the override remains
    // Pi's highest-precedence user layer.
    return mergeCacheCompat(...getEffectiveCompatSources(model, config).map(({ compat }) => compat));
  }

  function isOptionalString(value: unknown): boolean {
    return value === undefined || (typeof value === 'string' && value.length > 0);
  }

  function isOptionalBoolean(value: unknown): boolean {
    return value === undefined || typeof value === 'boolean';
  }

  function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
  }

  function isRecordOfStrings(value: unknown): boolean {
    const record = asRecord(value);
    return !!record && Object.values(record).every((entry) => typeof entry === 'string');
  }

  function isThinkingLevelMap(value: unknown): boolean {
    const map = asRecord(value);
    if (!map) return false;
    return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].every(
      (key) => map[key] === undefined || map[key] === null || typeof map[key] === 'string',
    );
  }

  function isValidModelCostTier(value: unknown): boolean {
    const tier = asRecord(value);
    return (
      !!tier &&
      isFiniteNumber(tier.inputTokensAbove) &&
      isFiniteNumber(tier.input) &&
      isFiniteNumber(tier.output) &&
      isFiniteNumber(tier.cacheRead) &&
      isFiniteNumber(tier.cacheWrite)
    );
  }

  function isValidModelCost(value: unknown, partial: boolean): boolean {
    const cost = asRecord(value);
    if (!cost) return false;
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
      if ((!partial || cost[key] !== undefined) && !isFiniteNumber(cost[key])) return false;
    }
    return cost.tiers === undefined || (Array.isArray(cost.tiers) && cost.tiers.every(isValidModelCostTier));
  }

  function isValidModelDefinition(value: unknown): boolean {
    const model = asRecord(value);
    if (!model || !isNonEmptyString(model.id)) return false;
    if (!isOptionalString(model.name) || !isOptionalString(model.api) || !isOptionalString(model.baseUrl)) return false;
    if (!isOptionalBoolean(model.reasoning) || !isValidCompatRecord(model.compat)) return false;
    if (model.thinkingLevelMap !== undefined && !isThinkingLevelMap(model.thinkingLevelMap)) return false;
    if (
      model.input !== undefined &&
      (!Array.isArray(model.input) || !model.input.every((entry) => entry === 'text' || entry === 'image'))
    )
      return false;
    if (model.cost !== undefined && !isValidModelCost(model.cost, false)) return false;
    if (model.contextWindow !== undefined && !isFiniteNumber(model.contextWindow)) return false;
    if (model.maxTokens !== undefined && !isFiniteNumber(model.maxTokens)) return false;
    if (model.samplingParams !== undefined && !asRecord(model.samplingParams)) return false;
    if (model.headers !== undefined && !isRecordOfStrings(model.headers)) return false;
    return true;
  }

  function isValidModelOverride(value: unknown): boolean {
    const override = asRecord(value);
    if (!override || !isValidCompatRecord(override.compat)) return false;
    if (!isOptionalString(override.name) || !isOptionalBoolean(override.reasoning)) return false;
    if (override.thinkingLevelMap !== undefined && !isThinkingLevelMap(override.thinkingLevelMap)) return false;
    if (
      override.input !== undefined &&
      (!Array.isArray(override.input) || !override.input.every((entry) => entry === 'text' || entry === 'image'))
    )
      return false;
    if (override.cost !== undefined && !isValidModelCost(override.cost, true)) return false;
    if (override.contextWindow !== undefined && !isFiniteNumber(override.contextWindow)) return false;
    if (override.maxTokens !== undefined && !isFiniteNumber(override.maxTokens)) return false;
    if (override.samplingParams !== undefined && !asRecord(override.samplingParams)) return false;
    if (override.headers !== undefined && !isRecordOfStrings(override.headers)) return false;
    return true;
  }

  function isValidOpenAICompletionsCompat(compat: UnknownRecord): boolean {
    const booleanKeys = [
      'supportsStore',
      'supportsDeveloperRole',
      'supportsReasoningEffort',
      'supportsUsageInStreaming',
      'requiresToolResultName',
      'requiresAssistantAfterToolResult',
      'requiresThinkingAsText',
      'requiresReasoningContentOnAssistantMessages',
      'supportsOpenAIGrammarTools',
      'supportsStrictMode',
      'sendSessionAffinityHeaders',
      'supportsLongCacheRetention',
    ];
    if (booleanKeys.some((key) => !isOptionalBoolean(compat[key]))) return false;
    if (
      compat.maxTokensField !== undefined &&
      compat.maxTokensField !== 'max_completion_tokens' &&
      compat.maxTokensField !== 'max_tokens'
    )
      return false;
    if (
      compat.thinkingFormat !== undefined &&
      ![
        'openai',
        'openrouter',
        'together',
        'baseten',
        'deepseek',
        'zai',
        'qwen',
        'chat-template',
        'qwen-chat-template',
        'string-thinking',
        'ant-ling',
      ].includes(typeof compat.thinkingFormat === 'string' ? compat.thinkingFormat : '')
    )
      return false;
    if (compat.cacheControlFormat !== undefined && compat.cacheControlFormat !== 'anthropic') return false;
    if (compat.deferredToolsMode !== undefined && compat.deferredToolsMode !== 'kimi') return false;
    if (
      compat.sessionAffinityFormat !== undefined &&
      !['openai', 'openai-nosession', 'openrouter'].includes(
        typeof compat.sessionAffinityFormat === 'string' ? compat.sessionAffinityFormat : '',
      )
    )
      return false;
    for (const key of NESTED_COMPAT_KEYS) {
      if (compat[key] !== undefined && !asRecord(compat[key])) return false;
    }
    return true;
  }

  function isValidOpenAIResponsesCompat(compat: UnknownRecord): boolean {
    const booleanKeys = [
      'supportsDeveloperRole',
      'supportsLongCacheRetention',
      'supportsStrictMode',
      'supportsOpenAIGrammarTools',
      'supportsAdditionalTools',
      'supportsToolSearch',
    ];
    if (booleanKeys.some((key) => !isOptionalBoolean(compat[key]))) return false;
    return (
      compat.sessionAffinityFormat === undefined ||
      ['openai', 'openai-nosession', 'openrouter'].includes(
        typeof compat.sessionAffinityFormat === 'string' ? compat.sessionAffinityFormat : '',
      )
    );
  }

  function isValidAnthropicMessagesCompat(compat: UnknownRecord): boolean {
    return [
      'supportsEagerToolInputStreaming',
      'supportsLongCacheRetention',
      'sendSessionAffinityHeaders',
      'supportsCacheControlOnTools',
      'supportsTemperature',
      'forceAdaptiveThinking',
      'allowEmptySignature',
      'supportsStrictTools',
      'supportsToolReferences',
    ].every((key) => isOptionalBoolean(compat[key]));
  }

  function isValidCompatRecord(value: unknown): boolean {
    if (value === undefined) return true;
    const compat = asRecord(value);
    return (
      !!compat &&
      !Object.prototype.hasOwnProperty.call(compat, 'supportsPromptCacheKey') &&
      (isValidOpenAICompletionsCompat(compat) ||
        isValidOpenAIResponsesCompat(compat) ||
        isValidAnthropicMessagesCompat(compat))
    );
  }

  function isValidModelsConfigForEffectiveCompat(value: unknown): boolean {
    const root = asRecord(value);
    const providers = asRecord(root?.providers);
    if (!root || !providers) return false;

    for (const providerValue of Object.values(providers)) {
      const provider = asRecord(providerValue);
      if (!provider) return false;
      if (
        !isOptionalString(provider.name) ||
        !isOptionalString(provider.baseUrl) ||
        !isOptionalString(provider.apiKey) ||
        !isOptionalString(provider.api)
      )
        return false;
      if (!isOptionalBoolean(provider.authHeader) || !isValidCompatRecord(provider.compat)) return false;
      if (provider.oauth !== undefined && provider.oauth !== 'radius') return false;
      if (provider.headers !== undefined && !isRecordOfStrings(provider.headers)) return false;
      if (
        provider.models !== undefined &&
        (!Array.isArray(provider.models) || !provider.models.every(isValidModelDefinition))
      )
        return false;
      const overrides = provider.modelOverrides === undefined ? undefined : asRecord(provider.modelOverrides);
      if (
        provider.modelOverrides !== undefined &&
        (!overrides || !Object.values(overrides).every(isValidModelOverride))
      )
        return false;
    }
    return true;
  }

  /** Keyed by the file text, so an unchanged models.json is not parsed again. */
  let modelsConfigCache: ModelsConfigCache | undefined;

  async function refreshModelsConfig(): Promise<void> {
    let text: string | undefined;
    try {
      text = await readTextIfExists(fs, MODELS_JSON_PATH, io);
    } catch {
      text = undefined;
    }
    const signature = text ?? 'missing';
    if (modelsConfigCache?.signature === signature) return;

    let value: unknown;
    if (text !== undefined) {
      try {
        const parsed = parseJsonc(text);
        value = isValidModelsConfigForEffectiveCompat(parsed) ? parsed : undefined;
      } catch {
        value = undefined;
      }
    }

    modelsConfigCache = { signature, value };
  }

  /** The models.json compat config as of the last refresh. */
  function effectiveCompatConfig(): unknown {
    return modelsConfigCache?.value;
  }

  async function readEffectiveCompatConfig(): Promise<unknown> {
    await refreshModelsConfig();
    return effectiveCompatConfig();
  }

  function getCompat(model: CacheModel | undefined): CacheCompat {
    if (!model) return {} as CacheCompat;
    return resolveEffectiveCompatFromConfig(model, effectiveCompatConfig());
  }

  function getModelsJsonDisplayPath(): string {
    const normalizedHome = homeDirectory.replace(/[\\/]+/g, sep).replace(/[\\/]+$/, '');
    const models = MODELS_JSON_PATH.replace(/[\\/]+/g, sep);
    if (!models.startsWith(`${normalizedHome}${sep}`)) return models;
    return `${sep === '\\' ? '%USERPROFILE%' : '~'}${models.slice(normalizedHome.length)}`;
  }

  function parseFooterStatsMode(value: unknown): FooterStatsMode | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim().toLowerCase();
    return normalized === 'session' || normalized === 'total' || normalized === 'process' ? normalized : undefined;
  }

  function parsePersistedCacheOptimizerConfig(value: unknown): PersistedCacheOptimizerConfig | undefined {
    const record = asRecord(value);
    if (!record || (record.version !== 1 && record.version !== 2 && record.version !== 3)) return undefined;
    const allowedTopLevel = new Set(
      record.version === 1
        ? ['version', 'footerMode']
        : record.version === 2
          ? ['version', 'footerMode', 'promptCacheKey']
          : ['version', 'footerMode', 'promptCacheKey', 'features'],
    );
    if (Object.keys(record).some((key) => !allowedTopLevel.has(key))) return undefined;
    const footerMode = parseFooterStatsMode(record.footerMode);
    if (record.footerMode !== undefined && !footerMode) return undefined;
    if (record.version === 1) return { version: 1, ...(footerMode ? { footerMode } : {}) };

    const rawFeatures = record.version === 3 ? record.features : undefined;
    if (rawFeatures !== undefined && !asRecord(rawFeatures)) return undefined;
    const featuresRecord = asRecord(rawFeatures);
    const featureNames = new Set<PersistedCacheOptimizerFeature>([
      'promptRewrite',
      'virtualRewrite',
      'skillCompression',
      'openAICacheKey',
      'toolOrder',
    ]);
    if (
      featuresRecord &&
      Object.keys(featuresRecord).some(
        (key) => !featureNames.has(key as PersistedCacheOptimizerFeature) || typeof featuresRecord[key] !== 'boolean',
      )
    )
      return undefined;

    const rawPromptCacheKey = record.promptCacheKey;
    if (rawPromptCacheKey !== undefined && !asRecord(rawPromptCacheKey)) return undefined;
    const promptCacheKey = asRecord(rawPromptCacheKey);
    if (promptCacheKey && Object.keys(promptCacheKey).some((key) => key !== 'omit')) return undefined;
    const omit = promptCacheKey?.omit;
    if (omit !== undefined && (!Array.isArray(omit) || omit.some((value): value is string => !isNonEmptyString(value))))
      return undefined;
    const stringOmit = omit as string[] | undefined;
    const uniqueOmit = stringOmit ? [...new Set(stringOmit.map((value) => value.trim()))].sort() : undefined;
    return {
      version: record.version === 3 ? 3 : 2,
      ...(footerMode ? { footerMode } : {}),
      ...(uniqueOmit && uniqueOmit.length > 0 ? { promptCacheKey: { omit: uniqueOmit } } : {}),
      ...(featuresRecord
        ? {
            features: Object.fromEntries(Object.entries(featuresRecord)) as Partial<
              Record<PersistedCacheOptimizerFeature, boolean>
            >,
          }
        : {}),
    } as PersistedCacheOptimizerConfigV3;
  }

  function normalizePersistedCacheOptimizerConfig(
    value: PersistedCacheOptimizerConfig | undefined,
  ): PersistedCacheOptimizerConfigV3 {
    if (!value) return { version: 2 };
    const features = value.version === 3 ? value.features : undefined;
    return {
      version: features ? 3 : 2,
      ...(value.footerMode ? { footerMode: value.footerMode } : {}),
      ...(value.version !== 1 && value.promptCacheKey ? { promptCacheKey: value.promptCacheKey } : {}),
      ...(features ? { features } : {}),
    };
  }

  async function readPersistedCacheOptimizerConfig(
    configPath: string = CONFIG_FILE_PATH,
  ): Promise<PersistedCacheOptimizerConfigV3> {
    try {
      const text = await readTextIfExists(fs, configPath, io);
      if (text === undefined) return { version: 2 };
      return normalizePersistedCacheOptimizerConfig(parsePersistedCacheOptimizerConfig(JSON.parse(text)));
    } catch (error) {
      emitWarn(`${LOG_PREFIX}: failed to read optimizer config; using defaults`, error);
      return { version: 2 };
    }
  }

  function resolveFooterStatsMode(
    configuredMode: FooterStatsMode | undefined,
    env: MutableEnv = environment,
  ): { mode: FooterStatsMode; source: FooterStatsModeSource } {
    if (configuredMode) return { mode: configuredMode, source: 'config' };
    const envMode = parseFooterStatsMode(env[FOOTER_MODE_ENV]);
    return envMode ? { mode: envMode, source: 'env' } : { mode: 'session', source: 'default' };
  }

  function footerStatsMode(
    env: MutableEnv = environment,
    configuredMode: FooterStatsMode | undefined = persistedFooterStatsMode,
  ): FooterStatsMode {
    return resolveFooterStatsMode(configuredMode, env).mode;
  }

  /** Read once, on the first refresh, like the original read at construction. */
  let persistedConfigLoaded = false;
  let persistedFooterStatsMode: FooterStatsMode | undefined;

  /** Loads the persisted optimizer config once and rereads models.json; call before the synchronous readers. */
  async function refreshFileConfig(): Promise<void> {
    if (!persistedConfigLoaded) {
      persistedConfigLoaded = true;
      persistedFooterStatsMode = (await readPersistedCacheOptimizerConfig()).footerMode;
    }
    await refreshModelsConfig();
  }

  function isAssistantMessage(message: unknown): boolean {
    return asRecord(message)?.role === 'assistant';
  }

  function getAssistantRecord(message: unknown): UnknownRecord | undefined {
    const record = asRecord(message);
    return record?.role === 'assistant' ? record : undefined;
  }

  function getModelIdNameTokenValues(model: CacheModel | undefined): string[] {
    if (!model) return [];
    return [model.id, model.name].map(lower).filter(Boolean);
  }

  function getAssistantMessageModelTokenValues(message: unknown): string[] {
    const record = asRecord(message);
    if (!record) return [];

    return ASSISTANT_MESSAGE_MODEL_TOKEN_KEYS.map((key) => lower(record[key])).filter(Boolean);
  }

  function hasAnyTokenContaining(tokens: string[], needles: string[]): boolean {
    return tokens.some((token) => needles.some((needle) => token.includes(needle)));
  }

  function modelOrAssistantMessageHas(message: unknown, model: CacheModel | undefined, needles: string[]): boolean {
    return hasAnyTokenContaining(
      [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)],
      needles,
    );
  }

  function isDeepSeekLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['deepseek']);
  }

  function isDeepSeekLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['deepseek']);
  }

  function isOpenAICompatibleApi(api: unknown): boolean {
    const value = lower(api);
    return value === 'openai-completions' || value === 'openai-responses';
  }

  function isOpenAICompatibleProxyApi(api: unknown): boolean {
    return lower(api) === 'openai-completions';
  }

  function isPiBuiltInLlamaCppModel(model: CacheModel | undefined): boolean {
    if (lower(model?.provider) !== 'llama.cpp' || !isOpenAICompatibleProxyApi(model?.api)) return false;

    // Pi's built-in llama.cpp provider supplies this exact explicit compat
    // fingerprint. Provider ids are extension-overridable and models.json can add
    // cache/routing overrides, so provider id alone must never imply exemption.
    // supportsUsageInStreaming is deliberately not part of the fingerprint: Pi
    // 0.82.x sets it false and Pi 0.83+ sets it true after fixing streamed usage,
    // and it carries no routing or cache configuration.
    const compat = getCompat(model);
    return (
      compat.supportsStore === false &&
      compat.supportsDeveloperRole === false &&
      compat.supportsReasoningEffort === false &&
      compat.supportsStrictMode === false &&
      compat.maxTokensField === 'max_tokens' &&
      compat.sendSessionAffinityHeaders === undefined &&
      compat.sessionAffinityFormat === undefined &&
      compat.supportsLongCacheRetention === undefined
    );
  }

  function hasAnthropicCacheTtlOrderError(message: unknown): boolean {
    const record = getAssistantRecord(message);
    if (record?.stopReason !== 'error' || typeof record.errorMessage !== 'string') return false;

    const error = lower(record.errorMessage);
    return (
      error.includes('cache_control') &&
      error.includes("ttl='1h'") &&
      error.includes("ttl='5m'") &&
      error.includes('must not come after')
    );
  }

  function isOpenAIFamilyToken(token: string): boolean {
    return token.includes('gpt-') || token.includes('chatgpt') || OPENAI_REASONING_MODEL_PATTERN.test(token);
  }

  function isOpenAIFamilyModel(model: CacheModel | undefined): boolean {
    return getModelIdNameTokenValues(model).some(isOpenAIFamilyToken);
  }

  function isOpenAIFamilyAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)].some(
      isOpenAIFamilyToken,
    );
  }

  function isClaudeLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['anthropic', 'claude']);
  }

  function isClaudeLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['anthropic', 'claude']);
  }

  function isGeminiLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['gemini', 'vertex']);
  }

  function isGeminiLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['gemini', 'vertex']);
  }

  const ADAPTIVE_OPUS_PATTERN =
    /(^|[/\s:_-])(opus-4[.-][6-9]|opus-4-[1-9][0-9]|opus-([5-9]|[1-9][0-9]))($|[-_.:/\s[])/i;

  const ADAPTIVE_SONNET_PATTERN =
    /(^|[/\s:_-])(sonnet-4[.-][6-9]|sonnet-4-[1-9][0-9]|sonnet-([5-9]|[1-9][0-9]))($|[-_.:/\s[])/i;

  const ADAPTIVE_FABLE_PATTERN = /(^|[/\s:_-])fable-([5-9]|[1-9][0-9])($|[-_.:/\s[])/i;

  function isAdaptiveGenerationModel(model: CacheModel | undefined): boolean {
    if (!model) return false;
    const tokens = getModelIdNameTokenValues(model);
    return tokens.some(
      (t) => ADAPTIVE_OPUS_PATTERN.test(t) || ADAPTIVE_SONNET_PATTERN.test(t) || ADAPTIVE_FABLE_PATTERN.test(t),
    );
  }

  function isKimiCodingAdaptiveModel(model: CacheModel | undefined): boolean {
    if (!model) return false;
    const provider = lower(model.provider);
    const baseUrl = lower(model.baseUrl);
    const isKimiCodingChannel = provider.includes('kimi-coding') || baseUrl.includes('api.kimi.com/coding');
    if (!isKimiCodingChannel) return false;

    const tokens = getModelIdNameTokenValues(model);
    return tokens.some(
      (token) =>
        token === 'k3' ||
        token.includes('kimi-k3') ||
        token.includes('kimi k3') ||
        token.includes('kimi-for-coding') ||
        token.includes('kimi for coding'),
    );
  }

  function isKimiCodingEmptySignatureModel(model: CacheModel | undefined): boolean {
    if (!isKimiCodingAdaptiveModel(model)) return false;
    return getModelIdNameTokenValues(model).some(
      (token) =>
        token === 'k3' ||
        token === 'kimi-k3' ||
        token.startsWith('kimi-k3-') ||
        token === 'kimi k3' ||
        token === 'kimi-for-coding' ||
        token === 'kimi for coding',
    );
  }

  function isAdaptiveThinkingCompatApplicable(model: CacheModel): boolean {
    // A routed registry miss may preserve the upstream API/model identity while
    // lacking a verified endpoint. Do not diagnose or suggest compat fixes for
    // that incomplete transport metadata; ordinary direct Anthropic models still
    // use their normal native adaptive-thinking check.
    if (isRoutedFallbackModel(model) && !isNonEmptyString(model.baseUrl)) {
      return false;
    }

    return (
      lower(model.api) === 'anthropic-messages' &&
      (isAdaptiveGenerationModel(model) || isKimiCodingAdaptiveModel(model))
    );
  }

  function describeMissingAdaptiveThinkingCompat(model: CacheModel): string[] {
    const compat = getCompat(model);
    const missing: string[] = [];
    if (compat.forceAdaptiveThinking !== true) {
      missing.push('forceAdaptiveThinking');
    }
    if (isKimiCodingEmptySignatureModel(model) && compat.allowEmptySignature !== true) {
      missing.push('allowEmptySignature');
    }
    return missing;
  }

  function buildAdaptiveThinkingCompatSuggestion(missing: string[]): Record<string, unknown> {
    const suggestion: Record<string, unknown> = {};
    if (missing.includes('forceAdaptiveThinking')) {
      suggestion.forceAdaptiveThinking = true;
    }
    if (missing.includes('allowEmptySignature')) {
      suggestion.allowEmptySignature = true;
    }
    return suggestion;
  }

  function appendAdaptiveThinkingCompatAdviceLines(
    lines: string[],
    missing: string[],
    placement: CompatAdvicePlacement = {},
  ): void {
    const suggestion = buildAdaptiveThinkingCompatSuggestion(missing);
    if (Object.keys(suggestion).length > 0) {
      lines.push('Suggested fix:');
      lines.push(JSON.stringify(suggestion, null, 2));
    }
    lines.push('- forceAdaptiveThinking: true tells Pi to use adaptive thinking format');
    lines.push("  (thinking: {type: 'adaptive'}) instead of legacy budget tokens format.");
    lines.push('  Without this flag, Pi sends legacy thinking which adaptive-only upstreams reject.');
    if (missing.includes('allowEmptySignature')) {
      lines.push(
        '- allowEmptySignature: true preserves Kimi Coding K3 thinking blocks whose replay signature is empty.',
      );
    }
    appendCredentialSafeProviderGuidance(lines, placement, suggestion);
  }

  function buildAdaptiveThinkingCompatWarningText(key: string, missing: string[]): string {
    const slashIdx = key.indexOf('/');
    const providerLabel = slashIdx > 0 ? key.slice(0, slashIdx) : key;
    const modelId = slashIdx > 0 ? key.slice(slashIdx + 1) : undefined;
    const modelsJsonPath = getModelsJsonDisplayPath();
    const lines: string[] = [
      `💡 pi-cache-optimizer: ${key} is an adaptive-generation model but merged compat lacks ${missing.join(' and ')}.`,
      `Without the required compat, Pi may send legacy thinking or replay thinking blocks incorrectly.`,
      `Edit ${modelsJsonPath} -> providers["${providerLabel}"] -> compat (at the same level as baseUrl/api/apiKey/models).`,
      '',
    ];
    appendAdaptiveThinkingCompatAdviceLines(lines, missing, { providerLabel, modelId });
    return lines.join('\n');
  }

  function isKimiLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['kimi']);
  }

  function isKimiLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['kimi']);
  }

  function isQwenLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['qwen']);
  }

  function isQwenLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['qwen']);
  }

  function isGLMLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['glm']);
  }

  function isGLMLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['glm']);
  }

  function isMiniMaxLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['minimax']);
  }

  function isMiniMaxLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['minimax']);
  }

  function isMimoLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['xiaomimimo']) || tokens.some((t) => MIMO_MODEL_PATTERN.test(t));
  }

  function isMimoLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['xiaomimimo']) || allTokens.some((t) => MIMO_MODEL_PATTERN.test(t));
  }

  function isHunyuanLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['hunyuan']);
  }

  function isHunyuanLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['hunyuan']);
  }

  function isMistralLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['mistral', 'mixtral', 'codestral']);
  }

  function isMistralLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['mistral', 'mixtral', 'codestral']);
  }

  function isGrokLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['grok']) || tokens.some((t) => XAI_MODEL_PATTERN.test(t));
  }

  function isGrokLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['grok']) || allTokens.some((t) => XAI_MODEL_PATTERN.test(t));
  }

  function isLlamaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['llama']);
  }

  function isLlamaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['llama']);
  }

  function isNemotronLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['nemotron']);
  }

  function isNemotronLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['nemotron']);
  }

  function isCohereLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['cohere', 'command-r']);
  }

  function isCohereLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['cohere', 'command-r']);
  }

  const YI_MODEL_PATTERN = /(^|[/\s:_-])yi($|[-_.:/\s])/;

  function isYiLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['yi-', '01-ai', 'zero-one']) || tokens.some((t) => YI_MODEL_PATTERN.test(t));
  }

  function isYiLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['yi-', '01-ai', 'zero-one']) || allTokens.some((t) => YI_MODEL_PATTERN.test(t))
    );
  }

  const DOUBAO_SEED_PATTERN = /(^|[/\s:_-])seed($|[-_.:/\s])/i;

  function isDoubaoLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return (
      hasAnyTokenContaining(tokens, ['doubao', '豆包', 'volcengine', 'bytedance', 'byte-dance']) ||
      tokens.some((t) => DOUBAO_SEED_PATTERN.test(t))
    );
  }

  function isDoubaoLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['doubao', '豆包', 'volcengine', 'bytedance', 'byte-dance']) ||
      allTokens.some((t) => DOUBAO_SEED_PATTERN.test(t))
    );
  }

  function isErnieLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), [
      'ernie',
      'wenxin',
      '文心',
      'yiyan',
      '一言',
      'baidu',
    ]);
  }

  function isErnieLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['ernie', 'wenxin', '文心', 'yiyan', '一言', 'baidu']);
  }

  function isBaichuanLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['baichuan', '百川']);
  }

  function isBaichuanLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['baichuan', '百川']);
  }

  function isStepFunLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['stepfun', 'step-']);
  }

  function isStepFunLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['stepfun', 'step-']);
  }

  function isSparkLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['spark', 'xinghuo', '星火', 'iflytek', '讯飞']);
  }

  function isSparkLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['spark', 'xinghuo', '星火', 'iflytek', '讯飞']);
  }

  function isInternLMLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['internlm', 'intern-lm', '书生']);
  }

  function isInternLMLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['internlm', 'intern-lm', '书生']);
  }

  function isGemmaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['gemma']);
  }

  function isGemmaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['gemma']);
  }

  const PHI_MODEL_PATTERN = /(^|[/\s:_-])phi($|[-_.:/\s])/i;

  function isPhiLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['phi-']) || tokens.some((t) => PHI_MODEL_PATTERN.test(t));
  }

  function isPhiLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['phi-']) || allTokens.some((t) => PHI_MODEL_PATTERN.test(t));
  }

  function isJambaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['jamba', 'ai21']);
  }

  function isJambaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['jamba', 'ai21']);
  }

  function isSolarLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['solar', 'upstage']);
  }

  function isSolarLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['solar', 'upstage']);
  }

  function isPerplexityLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['sonar', 'perplexity']) || tokens.some((t) => PPLX_MODEL_PATTERN.test(t));
  }

  function isPerplexityLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['sonar', 'perplexity']) || allTokens.some((t) => PPLX_MODEL_PATTERN.test(t))
    );
  }

  function isNovaLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['amazon-nova']) || tokens.some((t) => NOVA_MODEL_PATTERN.test(t));
  }

  function isNovaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['amazon-nova']) || allTokens.some((t) => NOVA_MODEL_PATTERN.test(t));
  }

  function isRekaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['reka']);
  }

  function isRekaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['reka']);
  }

  function isFalconLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['falcon', 'tiiuae']);
  }

  function isFalconLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['falcon', 'tiiuae']);
  }

  function isDbrxLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['dbrx', 'databricks']);
  }

  function isDbrxLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['dbrx', 'databricks']);
  }

  function isMptLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['mosaicml', 'mpt-']) || tokens.some((t) => MPT_MODEL_PATTERN.test(t));
  }

  function isMptLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['mosaicml', 'mpt-']) || allTokens.some((t) => MPT_MODEL_PATTERN.test(t));
  }

  function isStableLMLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['stablelm', 'stable-lm', 'stability-ai']);
  }

  function isStableLMLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['stablelm', 'stable-lm', 'stability-ai']);
  }

  function isAquilaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['aquila', 'baai']);
  }

  function isAquilaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['aquila', 'baai']);
  }

  function isExaoneLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['exaone']);
  }

  function isExaoneLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['exaone']);
  }

  function isHyperCLOVALikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['hyperclova', 'clova-x']);
  }

  function isHyperCLOVALikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['hyperclova', 'clova-x']);
  }

  function isLuminousLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return (
      hasAnyTokenContaining(tokens, ['luminous', 'aleph-alpha']) || tokens.some((t) => ALEPH_MODEL_PATTERN.test(t))
    );
  }

  function isLuminousLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['luminous', 'aleph-alpha']) ||
      allTokens.some((t) => ALEPH_MODEL_PATTERN.test(t))
    );
  }

  function isHermesLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['nous', 'hermes', 'openhermes']);
  }

  function isHermesLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['nous', 'hermes', 'openhermes']);
  }

  function isGraniteLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['granite', 'ibm-granite']);
  }

  function isGraniteLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['granite', 'ibm-granite']);
  }

  function isArcticLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['snowflake-arctic']) || tokens.some((t) => ARCTIC_MODEL_PATTERN.test(t));
  }

  function isArcticLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['snowflake-arctic']) || allTokens.some((t) => ARCTIC_MODEL_PATTERN.test(t))
    );
  }

  function isPanguLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['pangu', 'pan-gu', '盘古', 'huawei-pangu']);
  }

  function isPanguLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['pangu', 'pan-gu', '盘古', 'huawei-pangu']);
  }

  function isSenseNovaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['sensenova', 'sense-nova', 'sensechat', '商汤']);
  }

  function isSenseNovaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['sensenova', 'sense-nova', 'sensechat', '商汤']);
  }

  function isZhinaoLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['360gpt', '360-gpt', 'zhinao', '智脑']);
  }

  function isZhinaoLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['360gpt', '360-gpt', 'zhinao', '智脑']);
  }

  function isMiniCPMLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['minicpm', 'mini-cpm', 'openbmb']);
  }

  function isMiniCPMLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['minicpm', 'mini-cpm', 'openbmb']);
  }

  function isXVerseLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['xverse']);
  }

  function isXVerseLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['xverse']);
  }

  function isOrionLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return (
      hasAnyTokenContaining(tokens, ['orionstar', 'orion-star']) || tokens.some((t) => ORION_MODEL_PATTERN.test(t))
    );
  }

  function isOrionLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return (
      hasAnyTokenContaining(allTokens, ['orionstar', 'orion-star']) ||
      allTokens.some((t) => ORION_MODEL_PATTERN.test(t))
    );
  }

  function isOpenChatLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['openchat']);
  }

  function isOpenChatLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['openchat']);
  }

  function isVicunaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['vicuna']);
  }

  function isVicunaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['vicuna']);
  }

  function isWizardLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), [
      'wizardlm',
      'wizard-lm',
      'wizardcoder',
      'wizard-coder',
    ]);
  }

  function isWizardLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['wizardlm', 'wizard-lm', 'wizardcoder', 'wizard-coder']);
  }

  function isZephyrLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['zephyr']);
  }

  function isZephyrLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['zephyr']);
  }

  function isDolphinLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['dolphin']);
  }

  function isDolphinLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['dolphin']);
  }

  function isOpenOrcaLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['openorca', 'open-orca']);
  }

  function isOpenOrcaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['openorca', 'open-orca']);
  }

  function isStarlingLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['starling']);
  }

  function isStarlingLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['starling']);
  }

  function isBloomLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['bloom', 'bigscience']);
  }

  function isBloomLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['bloom', 'bigscience']);
  }

  function isRwkvLikeModel(model: CacheModel | undefined): boolean {
    return hasAnyTokenContaining(getModelIdNameTokenValues(model), ['rwkv']);
  }

  function isRwkvLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    return modelOrAssistantMessageHas(message, model, ['rwkv']);
  }

  function isAyaLikeModel(model: CacheModel | undefined): boolean {
    const tokens = getModelIdNameTokenValues(model);
    return hasAnyTokenContaining(tokens, ['aya-expanse']) || tokens.some((t) => AYA_MODEL_PATTERN.test(t));
  }

  function isAyaLikeAssistantMessage(message: unknown, model: CacheModel | undefined): boolean {
    const allTokens = [...getModelIdNameTokenValues(model), ...getAssistantMessageModelTokenValues(message)];
    return hasAnyTokenContaining(allTokens, ['aya-expanse']) || allTokens.some((t) => AYA_MODEL_PATTERN.test(t));
  }

  function modelKey(model: ModelIdentity): string {
    return `${model.provider}/${model.id}`;
  }

  function modelFromAssistantMessage(message: unknown, fallback: CacheModel | undefined): CacheModel | undefined {
    const record = getAssistantRecord(message);
    if (!record) return fallback;

    const id = firstNonEmptyString(record.responseModel, record.model, fallback?.id);
    const provider = firstNonEmptyString(record.provider, fallback?.provider);
    const api = firstNonEmptyString(record.api, fallback?.api) ?? '';
    if (!id || !provider) return fallback;

    const fallbackName = isNonEmptyString(fallback?.name) ? fallback.name : undefined;
    const preservesFallbackIdentity =
      !isVirtualRoutingModel(fallback) &&
      provider === fallback?.provider &&
      id === fallback?.id &&
      fallbackName !== undefined;

    return {
      ...fallback,
      id,
      // Direct providers such as kimi-coding may echo only a short model id
      // (`k3`) while the active model name (`Kimi K3`) carries the adapter token.
      // Preserve that display name only when response and fallback identities are
      // exactly the same; routed/different identities keep message-local naming.
      name: preservesFallbackIdentity ? fallbackName : id,
      provider,
      api,
      baseUrl: fallback?.baseUrl ?? '',
    } as CacheModel;
  }

  /** Physical catalog identity for native virtual dispatch, including registry misses. */
  function resolvePhysicalModel(dispatch: CacheModel, registered: CacheModel | undefined): CacheModel {
    const model =
      registered && registered.api !== PI_VIRTUAL_MODEL_API
        ? registered
        : {
            provider: dispatch.provider,
            id: dispatch.id,
            name: dispatch.name,
            api: dispatch.api === PI_VIRTUAL_MODEL_API ? '' : dispatch.api,
            baseUrl: '',
            [ROUTED_FALLBACK_MODEL_SYMBOL]: true,
          };
    const providers = asRecord(asRecord(effectiveCompatConfig())?.providers);
    const provider = asRecord(providers?.[model.provider]);
    const customModel = findLastExactModelDefinition(
      Array.isArray(provider?.models) ? provider.models : undefined,
      model.id,
    );
    const configuredApi = customModel?.api ?? provider?.api;
    const configuredBaseUrl = customModel?.baseUrl ?? provider?.baseUrl;
    const api = isNonEmptyString(model.api) ? model.api : isNonEmptyString(configuredApi) ? configuredApi : model.api;
    const baseUrl = isNonEmptyString(model.baseUrl)
      ? model.baseUrl
      : isNonEmptyString(configuredBaseUrl)
        ? configuredBaseUrl
        : model.baseUrl;
    return api === model.api && baseUrl === model.baseUrl ? model : { ...model, api, baseUrl };
  }

  function consolidateDirectProviderStatsModel(
    statsModel: CacheModel | undefined,
    ctxModel: CacheModel | undefined,
  ): CacheModel | undefined {
    if (!statsModel || !ctxModel) return statsModel;
    // Virtual routing providers keep message-local stats identity.
    if (isVirtualRoutingModel(ctxModel)) return statsModel;
    // Only consolidate within the same provider.
    if (statsModel.provider !== ctxModel.provider) return statsModel;
    // Only consolidate when both resolve to the same cache adapter object, so
    // genuinely different models sharing a provider (or sharing the same adapter
    // family id, e.g. GPT and GLM both report family id "openai") are never
    // merged. `selectAdapterForModel` returns the precise adapter object, so
    // object identity is the correct criterion.
    const statsAdapter = selectAdapterForModel(statsModel);
    const ctxAdapter = selectAdapterForModel(ctxModel);
    if (!statsAdapter || !ctxAdapter || statsAdapter !== ctxAdapter) return statsModel;
    // No drift , nothing to consolidate.
    if (statsModel.id === ctxModel.id) return statsModel;
    // Consolidate: pin stats to the active-model identity the footer reads.
    return {
      ...statsModel,
      id: ctxModel.id,
      name: ctxModel.name || ctxModel.id,
    };
  }

  function usageRecordFromAssistant(message: unknown): UnknownRecord | undefined {
    return asRecord(getAssistantRecord(message)?.usage);
  }

  function getNestedRecord(record: UnknownRecord | undefined, key: string): UnknownRecord | undefined {
    return asRecord(record?.[key]);
  }

  function getFirstNonNegativeNumber(...values: unknown[]): number | undefined {
    for (const value of values) {
      const number = getNumber(value);
      if (number !== undefined && number >= 0) return number;
    }
    return undefined;
  }

  function readCachedTokensFromDetails(details: UnknownRecord | undefined): number | undefined {
    return getFirstNonNegativeNumber(details?.cached_tokens, details?.cachedTokens);
  }

  function readCacheWriteFromDetails(details: UnknownRecord | undefined): number | undefined {
    return getFirstNonNegativeNumber(details?.cache_write_tokens, details?.cacheWriteTokens);
  }

  function getPiNormalizedUsage(message: unknown, allowInputOnly = false): UsageSnapshot | undefined {
    const usage = usageRecordFromAssistant(message);
    if (!usage) return undefined;

    const input = getNonNegativeNumber(usage, 'input');
    const cacheRead = getNonNegativeNumber(usage, 'cacheRead');
    const cacheWrite = getNonNegativeNumber(usage, 'cacheWrite');
    const hasCacheSignal = cacheRead !== undefined || cacheWrite !== undefined;

    if (!hasCacheSignal && (input === undefined || !allowInputOnly)) return undefined;

    // Under healthy Pi normalization input is the uncached portion, so
    // totalInput = input + cacheRead + cacheWrite gives the full prompt token count.
    // Guard against degenerate reads where a broken proxy omits prompt_tokens and
    // Pi's input falls to zero: totalInput must never be less than cacheRead + cacheWrite.
    const computed = (input ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
    const floor = (cacheRead ?? 0) + (cacheWrite ?? 0);
    return {
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      totalInput: computed >= floor ? computed : floor,
    };
  }

  function getDeepSeekRawUsage(message: unknown): UsageSnapshot | undefined {
    const usage = usageRecordFromAssistant(message);
    if (!usage) return undefined;

    const cacheRead = getFirstNonNegativeNumber(usage.prompt_cache_hit_tokens);
    if (cacheRead === undefined) return undefined;

    const cacheMiss = getFirstNonNegativeNumber(usage.prompt_cache_miss_tokens);
    const promptTokens = getFirstNonNegativeNumber(usage.prompt_tokens);
    // DeepSeek guarantees prompt_tokens = prompt_cache_hit_tokens + prompt_cache_miss_tokens.
    const totalInput = promptTokens ?? cacheRead + (cacheMiss ?? 0);

    return { cacheRead, cacheWrite: 0, totalInput };
  }

  function getOpenAIRawUsage(message: unknown): UsageSnapshot | undefined {
    const usage = usageRecordFromAssistant(message);
    if (!usage) return undefined;

    const promptDetails =
      getNestedRecord(usage, 'prompt_tokens_details') ?? getNestedRecord(usage, 'promptTokensDetails');
    const inputDetails = getNestedRecord(usage, 'input_tokens_details') ?? getNestedRecord(usage, 'inputTokensDetails');
    const cacheRead = readCachedTokensFromDetails(promptDetails) ?? readCachedTokensFromDetails(inputDetails);
    if (cacheRead === undefined) return undefined;

    const cacheWrite = readCacheWriteFromDetails(promptDetails) ?? readCacheWriteFromDetails(inputDetails) ?? 0;
    const totalInput =
      getFirstNonNegativeNumber(usage.prompt_tokens, usage.promptTokens, usage.input_tokens, usage.inputTokens) ??
      cacheRead + cacheWrite;

    return { cacheRead, cacheWrite, totalInput };
  }

  function getAnthropicRawUsage(message: unknown): UsageSnapshot | undefined {
    const usage = usageRecordFromAssistant(message);
    if (!usage) return undefined;

    const cacheRead = getFirstNonNegativeNumber(usage.cache_read_input_tokens, usage.cacheReadInputTokens);
    const cacheWrite = getFirstNonNegativeNumber(usage.cache_creation_input_tokens, usage.cacheCreationInputTokens);
    if (cacheRead === undefined && cacheWrite === undefined) return undefined;

    // Anthropic input_tokens = tokens after the last cache breakpoint (neither read nor written).
    const input = getFirstNonNegativeNumber(usage.input_tokens, usage.inputTokens) ?? 0;
    return {
      cacheRead: cacheRead ?? 0,
      cacheWrite: cacheWrite ?? 0,
      totalInput: input + (cacheRead ?? 0) + (cacheWrite ?? 0),
    };
  }

  function getGeminiRawUsage(message: unknown): UsageSnapshot | undefined {
    const record = getAssistantRecord(message);
    if (!record) return undefined;

    const usage = asRecord(record.usage);
    const metadata =
      getNestedRecord(record, 'usageMetadata') ??
      getNestedRecord(record, 'usage_metadata') ??
      getNestedRecord(usage, 'usageMetadata') ??
      getNestedRecord(usage, 'usage_metadata') ??
      usage;
    if (!metadata) return undefined;

    const cacheRead = getFirstNonNegativeNumber(metadata.cachedContentTokenCount, metadata.cached_content_token_count);
    if (cacheRead === undefined) return undefined;

    const totalInput =
      getFirstNonNegativeNumber(
        metadata.promptTokenCount,
        metadata.prompt_token_count,
        metadata.inputTokenCount,
        metadata.input_token_count,
        usage?.input_tokens,
        usage?.inputTokens,
        usage?.prompt_tokens,
        usage?.promptTokens,
      ) ?? cacheRead;

    return { cacheRead, cacheWrite: 0, totalInput };
  }

  function normalizeWithFallback(
    message: unknown,
    rawNormalizer: (message: unknown) => UsageSnapshot | undefined,
    options: { allowInputOnlyPiUsage?: boolean } = {},
  ): UsageSnapshot | undefined {
    return getPiNormalizedUsage(message, options.allowInputOnlyPiUsage) ?? rawNormalizer(message);
  }

  function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
  }

  function isOfficialOpenAIBaseUrl(model: CacheModel): boolean {
    const value = lower(model.baseUrl).trim();
    if (!value) {
      return lower(model.provider) === 'openai';
    }

    try {
      return new URL(value).hostname === 'api.openai.com';
    } catch {
      return value === 'api.openai.com' || value.startsWith('api.openai.com/');
    }
  }

  function isKnownThirdPartyOpenAIEndpoint(model: CacheModel): boolean {
    return isNonEmptyString(model.baseUrl) && !isOfficialOpenAIBaseUrl(model);
  }

  function describeMissingOpenAICompatibleProxyCompat(model: CacheModel): string[] {
    const compat = getCompat(model);
    const missing: string[] = [];

    if (!isOpenAICompatibleProxyApi(model.api)) return missing;
    if (!isKnownThirdPartyOpenAIEndpoint(model)) return missing;
    if (isPiBuiltInLlamaCppModel(model)) return missing;

    if (compat.sendSessionAffinityHeaders === undefined) {
      missing.push('sendSessionAffinityHeaders');
    }

    // Explicit `sendSessionAffinityHeaders: false` is a valid safe opt-out for
    // proxies/CDNs/WAFs that block Pi's custom affinity headers with HTTP 403.
    // Treat only a missing/undefined value as missing compat; do not mark an
    // intentional false override as ⚠️ compat or let /cache-optimizer fix turn it
    // back to true.
    //
    // NOTE: supportsLongCacheRetention is intentionally NOT checked here.
    // Per spec, it is optional/risky advisory text only and must NOT trigger
    // the ⚠️ compat marker. The before_provider_request hook proactively
    // strips prompt_cache_retention for models without explicit opt-in,
    // so 400 errors are prevented regardless of this compat flag.
    // Doctor/compat may mention it as optional guidance separately.

    return missing;
  }

  function buildSafeOpenAIProxyCompatSuggestion(missing: string[]): Record<string, boolean> {
    const suggestion: Record<string, boolean> = {};
    if (missing.includes('sendSessionAffinityHeaders')) {
      suggestion.sendSessionAffinityHeaders = true;
    }
    // supportsLongCacheRetention is NOT suggested here , per spec it is
    // optional/risky and must not appear in the copyable safe snippet.
    // The proactive stripping in before_provider_request handles 400 prevention.
    return suggestion;
  }

  function getPromptCacheRetentionUnsupportedHint(): string {
    return 'If this channel returns `400 Unsupported parameter: prompt_cache_retention`, remove/avoid `supportsLongCacheRetention`; this extension does not write that field directly, but Pi may send it when long retention is requested and compat says the proxy supports it.';
  }

  function hasPromptCacheRetentionUnsupportedText(value: unknown): boolean {
    const normalized = lower(value);
    if (!normalized.includes('prompt_cache_retention')) return false;

    return [
      'unsupported parameter',
      'unsupported_parameter',
      'unknown parameter',
      'not supported',
      'unsupported field',
      'extra inputs',
      'not permitted',
      'unrecognized',
    ].some((needle) => normalized.includes(needle));
  }

  function hasPromptCacheRetentionUnsupportedErrorMessage(message: unknown): boolean {
    const record = getAssistantRecord(message);
    return record?.stopReason === 'error' && hasPromptCacheRetentionUnsupportedText(record.errorMessage);
  }

  function hasPromptCacheKeyUnsupportedText(value: unknown): boolean {
    const normalized = lower(value)
      .replace(/["'`]/g, '')
      .replace(/[\s_-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const key = String.raw`(?:prompt ?cache ?key|promptcachekey)`;
    const field = String.raw`(?:parameter|field|input|argument)`;
    const unsupported = String.raw`(?:unsupported|unknown|unrecognized|unexpected|not supported|not allowed|not permitted|must be omitted|should be omitted)`;
    if (!new RegExp(key).test(normalized)) return false;

    // Keep this deliberately grammar-bound. A rejected value or a conditional
    // restriction (for example, "not allowed when temperature is set") is not
    // proof that the endpoint lacks support for the field itself.
    const terminal = String.raw`(?=$|[}\]>,.;])`;
    return (
      new RegExp(
        String.raw`(?:unsupported|unknown|unrecognized|unexpected)\s+${field}\s*[:=]?\s*${key}${terminal}`,
      ).test(normalized) ||
      new RegExp(
        String.raw`(?:extra\s+inputs?|${field}\s+not\s+(?:allowed|permitted|supported))\s*[:=]\s*${key}${terminal}`,
      ).test(normalized) ||
      new RegExp(String.raw`${key}(?:\s+${field})?\s*[:=]?\s*(?:is\s+)?${unsupported}${terminal}`).test(normalized)
    );
  }

  function hasPromptCacheKeyUnsupportedErrorMessage(message: unknown): boolean {
    const record = getAssistantRecord(message);
    return (
      record?.stopReason === 'error' &&
      getOptionalAssistantHttpStatus(record) === 400 &&
      hasPromptCacheKeyUnsupportedText(record.errorMessage)
    );
  }

  function isPromptCacheKeyUnsupportedApplicable(model: CacheModel): boolean {
    return isOpenAICompatibleApi(model.api);
  }

  function hasReasoningProtocolRejectionText(value: unknown): boolean {
    const normalized = lower(value).replace(/\s+/g, ' ').trim();
    if (!normalized) return false;

    // Match only a rejection that is attached to the `thinking` parameter. Do
    // not merely look for both parameter names: `reasoning_effort is not
    // supported; use thinking` is the opposite direction and must not activate
    // this fallback.
    const thinkingParameterRejectionPatterns = [
      /(?:^|[^a-z0-9_])["'`]?thinking["'`]?(?:\s+(?:parameter|field|argument))?\s*(?:is\s+)?(?:not supported|unsupported|unknown|unrecognized|not allowed|not permitted|rejected|invalid|not valid|not accepted|disallowed|not a valid(?:\s+(?:parameter|field|argument))?)(?![a-z0-9_])/,
      /(?:^|[^a-z0-9_])(?:unsupported|unknown|unrecognized|invalid|disallowed|rejected|not\s+(?:a\s+)?valid|not\s+accepted|not\s+allowed|not\s+permitted)(?:[_ ](?:parameter|field|argument))?\s*[:=]?\s*["'`]?thinking["'`]?(?![a-z0-9_])/,
      /(?:^|[^a-z0-9_])(?:extra\s+inputs?|additional\s+(?:inputs?|parameters?))\s+(?:are\s+)?(?:not permitted|not allowed|unsupported)\s*[:=]?\s*["'`]?thinking["'`]?(?![a-z0-9_])/,
    ];
    let rejectionEnd = -1;
    for (const pattern of thinkingParameterRejectionPatterns) {
      const match = pattern.exec(normalized);
      if (match && match.index + match[0].length > rejectionEnd) {
        rejectionEnd = match.index + match[0].length;
      }
    }
    if (rejectionEnd < 0) return false;

    // The provider must direct the caller to reasoning_effort after the
    // rejection. Limiting this to the short suffix after the matched rejection
    // keeps generic documentation or an unrelated earlier sentence from being
    // treated as runtime protocol evidence.
    const recommendation = normalized.slice(rejectionEnd, rejectionEnd + 260);
    if (!/\breasoning[_.]effort\b/.test(recommendation)) return false;

    const recommendationClauses = recommendation.split(/[.;!?\n]/);
    return recommendationClauses.some((clause) => {
      if (!/\breasoning[_.]effort\b/.test(clause)) return false;
      // A target mentioned inside a negated/disabled clause is not positive
      // protocol guidance, even if words such as `must` or `supported` occur.
      if (
        /\b(?:do\s+not|don't|never|avoid)\s+(?:use|set|send|pass|provide)?\s*["'`]?reasoning[_.]effort\b/.test(
          clause,
        ) ||
        /\breasoning[_.]effort\b[^.;]{0,80}\b(?:must|should|may|do)\s+(?:not|never)\b/.test(clause) ||
        /\breasoning[_.]effort\b[^.;]{0,80}\b(?:unsupported|disabled|unavailable|not\s+(?:supported|accepted|allowed|available|enabled|required|recommended|expected))\b/.test(
          clause,
        )
      )
        return false;

      return [
        /(?:use|try|set|send|pass|provide)\s+(?:the\s+)?(?:top[- ]level\s+)?["'`]?reasoning[_.]effort["'`]?(?![a-z0-9_])/,
        /(?:reasoning[_.]effort)\b[^.;]{0,120}(?:instead|required|must\s+be|should\s+be|is\s+(?:supported|accepted|preferred|recommended|expected))\b/,
        /(?:parameter|field|option)\s+(?:is|should be)\s+["'`]?reasoning[_.]effort["'`]?(?![a-z0-9_])/,
        /instead[^.;]{0,120}(?:use|try|set|send|pass|provide)\s+(?:the\s+)?["'`]?reasoning[_.]effort["'`]?(?![a-z0-9_])/,
        /(?:replace|change|switch)\s+(?:the\s+)?["'`]?thinking["'`]?\s+(?:with|to)\s+["'`]?reasoning[_.]effort["'`]?(?![a-z0-9_])/,
      ].some((pattern) => pattern.test(clause));
    });
  }

  function getOptionalAssistantHttpStatus(record: UnknownRecord): number | undefined {
    const readStatus = (value: unknown): number | undefined => {
      if (typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599) return value;
      if (typeof value === 'string' && /^\d{3}$/.test(value.trim())) {
        const parsed = Number(value.trim());
        return parsed >= 100 && parsed <= 599 ? parsed : undefined;
      }
      return undefined;
    };

    for (const key of ['status', 'statusCode', 'httpStatus', 'httpStatusCode']) {
      const status = readStatus(record[key]);
      if (status !== undefined) return status;
    }

    // Foreign/provider adapters sometimes put the HTTP status under a
    // diagnostic `details`, `error`, or `cause` object rather than exposing it
    // on the finalized assistant message itself. Traverse only these known
    // diagnostic wrappers, with a small depth bound; never inspect arbitrary
    // payload/message fields for a number that happens to look like a status.
    const scanDiagnosticStatus = (value: unknown, depth: number): number | undefined => {
      if (depth > 2) return undefined;
      if (Array.isArray(value)) {
        for (const item of value) {
          const status = scanDiagnosticStatus(item, depth + 1);
          if (status !== undefined) return status;
        }
        return undefined;
      }
      const source = asRecord(value);
      if (!source) return undefined;
      for (const key of ['status', 'statusCode', 'httpStatus', 'httpStatusCode', 'code']) {
        const status = readStatus(source[key]);
        if (status !== undefined) return status;
      }
      for (const key of ['details', 'error', 'cause', 'diagnostics']) {
        const status = scanDiagnosticStatus(source[key], depth + 1);
        if (status !== undefined) return status;
      }
      return undefined;
    };
    for (const key of ['diagnostics', 'diagnostic', 'details', 'error', 'cause']) {
      const status = scanDiagnosticStatus(record[key], 0);
      if (status !== undefined) return status;
    }

    // Pi's built-in OpenAI-compatible adapters normally prefix a provider error
    // body with the HTTP status (for example `400: {...}` or
    // `OpenAI API error (400): ...`). Only parse status-shaped prefixes; never
    // search arbitrary body text where a model id or payload number could be
    // mistaken for a response status.
    if (typeof record.errorMessage === 'string') {
      const errorText = record.errorMessage;
      const matches = [
        /^\s*([1-5]\d{2})\b/,
        /^\s*(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:(]?\s*([1-5]\d{2})\b/i,
        /^\s*[^():\n]{1,100}\(\s*([1-5]\d{2})\b/,
        /^\s*(?:error|api\s+error|provider\s+error|request\s+failed|http\s+error)\s*[:(]\s*([1-5]\d{2})\b/i,
      ];
      for (const pattern of matches) {
        const match = pattern.exec(errorText);
        if (match) return Number(match[1]);
      }
    }
    return undefined;
  }

  function hasReasoningProtocolRejectionErrorMessage(message: unknown): boolean {
    const record = getAssistantRecord(message);
    if (!record || record.stopReason !== 'error') return false;
    // Finalized assistant messages do not expose a separate status field in the
    // normal Pi path, so recover it only from structured diagnostics or the
    // adapter's status-shaped error prefix. A text-only 400-looking parameter
    // message is not enough evidence for a protocol repair.
    return getOptionalAssistantHttpStatus(record) === 400 && hasReasoningProtocolRejectionText(record.errorMessage);
  }

  function isReasoningProtocolRejectionSignalApplicable(model: CacheModel | undefined): boolean {
    // A provider error can teach us which protocol it expects, so this gate is
    // intentionally broader than the explicit DeepSeek-format diagnostic gate.
    // The model family identifies the affected cache/compat bucket; the error
    // text, not the model name, supplies the wire-protocol evidence.
    return !!model && isOpenAICompatibleProxyApi(model.api) && isDeepSeekLikeModel(model);
  }

  function isReasoningProtocolRejectionForModel(message: unknown, model: CacheModel | undefined): boolean {
    if (!model || !isReasoningProtocolRejectionSignalApplicable(model)) return false;
    if (!hasReasoningProtocolRejectionErrorMessage(message)) return false;
    const record = getAssistantRecord(message);
    if (!record) return false;
    const messageProvider = firstNonEmptyString(record.provider);
    const messageModel = firstNonEmptyString(record.responseModel, record.model);
    // An explicit identity in the finalized assistant error is authoritative.
    // Do not broaden a model-scoped observation to another DeepSeek-named model.
    return (!messageProvider || messageProvider === model.provider) && (!messageModel || messageModel === model.id);
  }

  function buildProviderCompatOverride(
    providerLabel: string,
    compat: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      providers: {
        [providerLabel]: {
          compat,
        },
      },
    };
  }

  function buildModelCompatOverride(
    providerLabel: string,
    modelId: string,
    compat: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      providers: {
        [providerLabel]: {
          modelOverrides: {
            [modelId]: {
              compat,
            },
          },
        },
      },
    };
  }

  function appendCredentialSafeProviderGuidance(
    lines: string[],
    placement: CompatAdvicePlacement,
    compatSuggestion: Record<string, unknown>,
  ): void {
    const providerLabel = placement.providerLabel;
    if (!providerLabel) return;

    lines.push('');
    lines.push('If this channel has no models.json provider entry yet:');
    lines.push('- Keep existing authentication as-is; do not copy credentials, tokens, or API keys.');
    lines.push(`- Add only cache/routing compat overrides in ${getModelsJsonDisplayPath()}.`);

    if (Object.keys(compatSuggestion).length === 0) {
      lines.push('- No safe copyable override is available for the missing flags shown above.');
      return;
    }

    lines.push('Provider-level minimal override:');
    lines.push(JSON.stringify(buildProviderCompatOverride(providerLabel, compatSuggestion), null, 2));

    if (placement.modelId) {
      lines.push('Single-model override (use this if only this model should change):');
      lines.push(JSON.stringify(buildModelCompatOverride(providerLabel, placement.modelId, compatSuggestion), null, 2));
    }
  }

  function appendOpenAIProxyCompatAdviceLines(
    lines: string[],
    missing: string[],
    options: { includeJsonIntro?: boolean } & CompatAdvicePlacement = {},
  ): void {
    const suggestion = buildSafeOpenAIProxyCompatSuggestion(missing);
    const hasSafeSuggestion = Object.keys(suggestion).length > 0;

    if (hasSafeSuggestion) {
      if (options.includeJsonIntro !== false) {
        lines.push('Safe default suggestion:');
      }
      lines.push(JSON.stringify(suggestion, null, 2));
    }

    if (missing.includes('sendSessionAffinityHeaders')) {
      lines.push(
        '- sendSessionAffinityHeaders: recommended for third-party proxies when supported; it helps keep one Pi session on the same upstream/backend.',
      );
    }
    appendCredentialSafeProviderGuidance(lines, options, suggestion);
  }

  function buildOpenAIProxyCompatWarningText(key: string, missing: string[]): string {
    // Extract provider id from the model key (e.g. "otokapi/gpt-5.5" -> "otokapi").
    // If no slash is found, fall back to the key itself.
    const slashIdx = key.indexOf('/');
    const providerLabel = slashIdx > 0 ? key.slice(0, slashIdx) : key;
    const modelId = slashIdx > 0 ? key.slice(slashIdx + 1) : undefined;

    const modelsJsonPath = getModelsJsonDisplayPath();
    const lines: string[] = [
      `💡 pi-cache-optimizer: ${key} is a third-party OpenAI-compatible proxy but merged compat lacks ${missing.join(' and ')}.`,
      `Review a precise model-scoped repair (or edit ${modelsJsonPath} -> providers["${providerLabel}"] -> compat manually).`,
      ``,
    ];

    appendOpenAIProxyCompatAdviceLines(lines, missing, { providerLabel, modelId });

    return lines.join('\n');
  }

  function isDeepSeekWireCompatApplicable(model: CacheModel): boolean {
    // `thinkingFormat` is the only wire-protocol signal. The model family is
    // still name/id based for adapter selection, while provider, URL, and
    // supportsReasoningEffort remain deliberately irrelevant here.
    return (
      isDeepSeekLikeModel(model) &&
      isOpenAICompatibleProxyApi(model.api) &&
      getCompat(model).thinkingFormat === 'deepseek'
    );
  }

  function describeMissingDeepSeekCompat(model: CacheModel): string[] {
    if (!isDeepSeekWireCompatApplicable(model)) return [];

    const compat = getCompat(model);
    const missing: string[] = [];
    if (compat.requiresReasoningContentOnAssistantMessages !== true) {
      missing.push('requiresReasoningContentOnAssistantMessages');
    }
    return missing;
  }

  function isDeepSeekCompatCheckApplicable(model: CacheModel): boolean {
    return isDeepSeekWireCompatApplicable(model);
  }

  function describeMissingCacheCompatForModel(model: CacheModel): string[] {
    if (isAdaptiveThinkingCompatApplicable(model)) {
      return describeMissingAdaptiveThinkingCompat(model);
    }

    const missing = describeMissingOpenAICompatibleProxyCompat(model);
    if (isDeepSeekWireCompatApplicable(model)) {
      missing.push(...describeMissingDeepSeekCompat(model));
    }
    return missing;
  }

  function buildDeepSeekCompatSuggestion(missing: string[]): Record<string, unknown> {
    const suggestion: Record<string, unknown> = {
      ...buildSafeOpenAIProxyCompatSuggestion(missing),
    };
    if (missing.includes('requiresReasoningContentOnAssistantMessages')) {
      suggestion.requiresReasoningContentOnAssistantMessages = true;
    }
    return suggestion;
  }

  function appendDeepSeekCompatAdviceLines(
    lines: string[],
    missing: string[],
    placement: CompatAdvicePlacement = {},
  ): void {
    const suggestion = buildDeepSeekCompatSuggestion(missing);
    if (Object.keys(suggestion).length > 0) {
      lines.push('Recommended DeepSeek reasoning/replay compat snippet:');
      lines.push(JSON.stringify(suggestion, null, 2));
    }

    if (missing.includes('requiresReasoningContentOnAssistantMessages')) {
      lines.push(
        '- requiresReasoningContentOnAssistantMessages: true keeps replayed assistant turns compatible with an explicitly selected DeepSeek reasoning wire format.',
      );
    }
    if (missing.includes('sendSessionAffinityHeaders')) {
      lines.push(
        '- sendSessionAffinityHeaders: recommended for third-party OpenAI-compatible proxies when supported; it helps keep one Pi session on the same upstream/backend.',
      );
    }

    appendCredentialSafeProviderGuidance(lines, placement, suggestion);
  }

  function buildDeepSeekCompatWarningText(key: string, missing: string[]): string {
    const slashIdx = key.indexOf('/');
    const providerLabel = slashIdx > 0 ? key.slice(0, slashIdx) : key;
    const modelId = slashIdx > 0 ? key.slice(slashIdx + 1) : undefined;
    const modelsJsonPath = getModelsJsonDisplayPath();
    const lines: string[] = [
      `💡 pi-cache-optimizer: ${key} is DeepSeek-like but merged compat lacks ${missing.join(' and ')}.`,
      `Proxies may reduce or hide cache hits. Edit ${modelsJsonPath} -> providers["${providerLabel}"] -> compat (at the same level as baseUrl/api/apiKey/models).`,
      '',
    ];

    appendDeepSeekCompatAdviceLines(lines, missing, { providerLabel, modelId });

    return lines.join('\n');
  }

  const CACHE_PROVIDER_ADAPTERS: CacheProviderAdapter[] = [
    {
      id: 'deepseek',
      label: 'DS cache',
      matchesModel: isDeepSeekLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isDeepSeekLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getDeepSeekRawUsage, { allowInputOnlyPiUsage: true });
      },
      warningText(model) {
        const missing = describeMissingCacheCompatForModel(model);
        if (missing.length === 0) return undefined;

        const key = modelKey(model);
        return isDeepSeekWireCompatApplicable(model)
          ? buildDeepSeekCompatWarningText(key, missing)
          : buildOpenAIProxyCompatWarningText(key, missing);
      },
    },
    {
      id: 'claude',
      label: 'Claude cache',
      showCacheWrite: true,
      matchesModel: isClaudeLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isClaudeLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getAnthropicRawUsage);
      },
      warningText(model) {
        if (!isClaudeLikeModel(model) || !isOpenAICompatibleApi(model.api) || isPiBuiltInLlamaCppModel(model))
          return undefined;
        if (getCompat(model).cacheControlFormat === 'anthropic') return undefined;

        return (
          `💡 Cache optimizer: ${modelKey(model)} looks Claude/Anthropic-like but OpenAI-compatible compat lacks cacheControlFormat: "anthropic". ` +
          'Pi may not place Anthropic cache_control breakpoints unless this endpoint supports and enables that compat flag.'
        );
      },
    },
    {
      id: 'openai',
      label: 'OpenAI cache',
      matchesModel: isOpenAIFamilyModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isOpenAIFamilyAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'gemini',
      label: 'Gemini cache',
      matchesModel: isGeminiLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isGeminiLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getGeminiRawUsage);
      },
    },
    // ── Non-GPT OpenAI-compatible adapters ──────────────────────
    {
      id: 'openai' as CacheProviderId,
      label: 'Kimi cache',
      matchesModel: isKimiLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isKimiLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Qwen cache',
      matchesModel: isQwenLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isQwenLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'GLM cache',
      matchesModel: isGLMLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isGLMLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'MiniMax cache',
      matchesModel: isMiniMaxLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isMiniMaxLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Mimo cache',
      matchesModel: isMimoLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isMimoLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Hunyuan cache',
      matchesModel: isHunyuanLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isHunyuanLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    // ── More OpenAI-compatible adapters ──────────────────────────
    {
      id: 'openai' as CacheProviderId,
      label: 'Mistral cache',
      matchesModel: isMistralLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isMistralLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Grok cache',
      matchesModel: isGrokLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isGrokLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Llama cache',
      matchesModel: isLlamaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isLlamaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Nemotron cache',
      matchesModel: isNemotronLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isNemotronLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Cohere cache',
      matchesModel: isCohereLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isCohereLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Yi cache',
      matchesModel: isYiLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isYiLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    // ── More OpenAI-compatible adapters (batch 2) ───────────────────
    {
      id: 'openai' as CacheProviderId,
      label: 'Doubao cache',
      matchesModel: isDoubaoLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isDoubaoLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'ERNIE cache',
      matchesModel: isErnieLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isErnieLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Baichuan cache',
      matchesModel: isBaichuanLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isBaichuanLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'StepFun cache',
      matchesModel: isStepFunLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isStepFunLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Spark cache',
      matchesModel: isSparkLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isSparkLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'InternLM cache',
      matchesModel: isInternLMLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isInternLMLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Gemma cache',
      matchesModel: isGemmaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isGemmaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Phi cache',
      matchesModel: isPhiLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isPhiLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Jamba cache',
      matchesModel: isJambaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isJambaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Solar cache',
      matchesModel: isSolarLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isSolarLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    // ── New OpenAI-compatible adapters (batch 3, 12 families) ────────
    {
      id: 'openai' as CacheProviderId,
      label: 'Sonar cache',
      matchesModel: isPerplexityLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isPerplexityLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Nova cache',
      matchesModel: isNovaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isNovaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Reka cache',
      matchesModel: isRekaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isRekaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Falcon cache',
      matchesModel: isFalconLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isFalconLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'DBRX cache',
      matchesModel: isDbrxLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isDbrxLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'MPT cache',
      matchesModel: isMptLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isMptLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'StableLM cache',
      matchesModel: isStableLMLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isStableLMLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Aquila cache',
      matchesModel: isAquilaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isAquilaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'EXAONE cache',
      matchesModel: isExaoneLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isExaoneLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'HyperCLOVA cache',
      matchesModel: isHyperCLOVALikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isHyperCLOVALikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Luminous cache',
      matchesModel: isLuminousLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isLuminousLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Hermes cache',
      matchesModel: isHermesLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isHermesLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    // ── More OpenAI-compatible adapters (batch 4, 18 families) ────────
    {
      id: 'openai' as CacheProviderId,
      label: 'Granite cache',
      matchesModel: isGraniteLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isGraniteLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Arctic cache',
      matchesModel: isArcticLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isArcticLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Pangu cache',
      matchesModel: isPanguLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isPanguLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'SenseNova cache',
      matchesModel: isSenseNovaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isSenseNovaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Zhinao cache',
      matchesModel: isZhinaoLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isZhinaoLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'MiniCPM cache',
      matchesModel: isMiniCPMLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isMiniCPMLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'XVERSE cache',
      matchesModel: isXVerseLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isXVerseLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Orion cache',
      matchesModel: isOrionLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isOrionLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'OpenChat cache',
      matchesModel: isOpenChatLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isOpenChatLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Vicuna cache',
      matchesModel: isVicunaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isVicunaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Wizard cache',
      matchesModel: isWizardLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isWizardLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Zephyr cache',
      matchesModel: isZephyrLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isZephyrLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Dolphin cache',
      matchesModel: isDolphinLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isDolphinLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'OpenOrca cache',
      matchesModel: isOpenOrcaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isOpenOrcaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Starling cache',
      matchesModel: isStarlingLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isStarlingLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'BLOOM cache',
      matchesModel: isBloomLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isBloomLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'RWKV cache',
      matchesModel: isRwkvLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isRwkvLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
    {
      id: 'openai' as CacheProviderId,
      label: 'Aya cache',
      matchesModel: isAyaLikeModel,
      matchesAssistantMessage(message, model) {
        if (!isAssistantMessage(message)) return false;
        return isAyaLikeAssistantMessage(message, model);
      },
      normalizeUsage(message) {
        return normalizeWithFallback(message, getOpenAIRawUsage);
      },
      warningText(model) {
        const missing = describeMissingOpenAICompatibleProxyCompat(model);
        if (missing.length === 0) return undefined;
        return buildOpenAIProxyCompatWarningText(modelKey(model), missing);
      },
    },
  ];

  function selectAdapterForModel(model: CacheModel | undefined): CacheProviderAdapter | undefined {
    // A native virtual selection has no cache identity of its own; stats always
    // belong to the physical model it routed to.
    if (isNativeVirtualModel(model)) return undefined;
    return CACHE_PROVIDER_ADAPTERS.find((adapter) => adapter.matchesModel(model));
  }

  function selectAdapterForAssistantMessage(
    message: unknown,
    model: CacheModel | undefined,
  ): CacheProviderAdapter | undefined {
    // Assistant message metadata is request-local and authoritative for virtual
    // routing providers. Use it first for every model; direct providers normally
    // echo the same provider/model and therefore remain unchanged.
    const responseModel = modelFromAssistantMessage(message, model);
    return CACHE_PROVIDER_ADAPTERS.find((adapter) => adapter.matchesAssistantMessage(message, responseModel));
  }

  function notifyCacheCompatIfNeeded(
    model: CacheModel | undefined,
    notify: (text: string, level: 'warning') => void,
    warnedModels: Set<string>,
  ): void {
    if (!model) return;

    // A protocol rejection is retained separately from ordinary compat warnings;
    // it is surfaced once by the response hook and can be used by a later fix.
    // Do not turn it into an automatic write here.

    // Native anthropic-messages adaptive thinking compat check.
    // Adapter warningText only fires for OpenAI-compatible APIs, so native
    // Anthropic and Kimi Coding adaptive models need a separate check.
    if (isAdaptiveThinkingCompatApplicable(model)) {
      const missing = describeMissingAdaptiveThinkingCompat(model);
      if (missing.length > 0) {
        const key = `adaptive-thinking:${modelKey(model)}`;
        if (!warnedModels.has(key)) {
          warnedModels.add(key);
          notify(buildAdaptiveThinkingCompatWarningText(modelKey(model), missing), 'warning');
        }
      }
      // Still check adapter warnings for other compat issues.
    }

    const adapter = selectAdapterForModel(model);
    const text = adapter?.warningText?.(model);
    if (!adapter || !text) return;

    const affinityOnly =
      adapter.warningText !== undefined &&
      describeMissingOpenAICompatibleProxyCompat(model).length === 1 &&
      describeMissingCacheCompatForModel(model).length === 1;
    const key = affinityOnly ? `proxy-affinity:${model.provider}` : `${adapter.id}:${modelKey(model)}`;
    if (warnedModels.has(key)) return;
    warnedModels.add(key);

    notify(text, 'warning');
  }

  function currentLocalDay(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  function emptyCacheStats(day = currentLocalDay()): CacheStats {
    return {
      day,
      totalRequests: 0,
      hitRequests: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      totalInputTokens: 0,
    };
  }

  function addUsageToCacheStats(stats: CacheStats, usage: UsageSnapshot): void {
    stats.totalRequests += 1;
    if (usage.cacheRead > 0) stats.hitRequests += 1;
    stats.cachedInputTokens += usage.cacheRead;
    stats.cacheWriteInputTokens += usage.cacheWrite;
    stats.totalInputTokens += usage.totalInput;
  }

  function formatTokenCount(value: number): string {
    const millions = Math.max(0, Math.round(value)) / 1_000_000;
    if (millions === 0) return '0M';
    if (millions < 0.001) return `${millions.toFixed(4)}M`;
    if (millions < 0.01) return `${millions.toFixed(3)}M`;
    if (millions >= 10) return `${millions.toFixed(1)}M`;
    return `${millions.toFixed(2)}M`;
  }

  function formatCacheStats(
    adapter: CacheProviderAdapter,
    stats: CacheStats,
    t: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string = (
      _key,
      fallback,
      vars,
    ) => formatMessage(fallback, vars),
  ): string {
    const unavailable = t('cache.status.unavailable', 'n/a');
    const tokenPercent =
      stats.totalInputTokens > 0
        ? `${((stats.cachedInputTokens / stats.totalInputTokens) * 100).toFixed(1)}%`
        : unavailable;
    const requestPercent =
      stats.totalRequests > 0 ? `${((stats.hitRequests / stats.totalRequests) * 100).toFixed(1)}%` : unavailable;
    const writeText =
      adapter.showCacheWrite && stats.cacheWriteInputTokens > 0
        ? t('cache.status.write', '·write {tokens}', { tokens: formatTokenCount(stats.cacheWriteInputTokens) })
        : '';
    return t(
      'cache.status.summary',
      '{provider} cache: cached tokens {tokenPercent} ({cached}/{total}) · requests hit {requestPercent} ({hits}/{requests}){write}',
      {
        provider: adapter.label.replace(/ cache$/u, ''),
        tokenPercent,
        cached: formatTokenCount(stats.cachedInputTokens),
        total: formatTokenCount(stats.totalInputTokens),
        requestPercent,
        hits: stats.hitRequests,
        requests: stats.totalRequests,
        write: writeText,
      },
    );
  }

  function prefixFooterStatus(statusText: string | undefined): string | undefined {
    if (!statusText || statusText.startsWith('· ')) return statusText;
    return `· ${statusText}`;
  }

  function hasMissingUsageFields(message: unknown, adapter: CacheProviderAdapter): boolean {
    const usage = usageRecordFromAssistant(message);
    if (!usage) return true;

    // Check Pi-normalized fields
    const input = getNonNegativeNumber(usage, 'input');
    const cacheRead = getNonNegativeNumber(usage, 'cacheRead');
    const cacheWrite = getNonNegativeNumber(usage, 'cacheWrite');

    // If Pi-normalized fields exist with non-zero values, usage is present
    if (cacheRead !== undefined || cacheWrite !== undefined || (input !== undefined && input > 0)) {
      return false;
    }

    // Check raw usage for the adapter's provider family
    const rawUsage = adapter.normalizeUsage(message);
    if (!rawUsage || (rawUsage.cacheRead === 0 && rawUsage.cacheWrite === 0 && rawUsage.totalInput === 0)) {
      return true;
    }

    return false;
  }

  function parseCacheStats(value: unknown): CacheStats | undefined {
    const stats = asRecord(value);
    if (!stats || typeof stats.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(stats.day)) {
      return undefined;
    }

    const totalRequests = getNonNegativeNumber(stats, 'totalRequests');
    const hitRequests = getNonNegativeNumber(stats, 'hitRequests');
    const cachedInputTokens = getNonNegativeNumber(stats, 'cachedInputTokens');
    const cacheWriteInputTokens = getNonNegativeNumber(stats, 'cacheWriteInputTokens') ?? 0;
    const totalInputTokens = getNonNegativeNumber(stats, 'totalInputTokens');

    if (
      totalRequests === undefined ||
      hitRequests === undefined ||
      cachedInputTokens === undefined ||
      totalInputTokens === undefined ||
      hitRequests > totalRequests ||
      cachedInputTokens > totalInputTokens ||
      cacheWriteInputTokens > totalInputTokens
    ) {
      return undefined;
    }

    return {
      day: stats.day,
      totalRequests,
      hitRequests,
      cachedInputTokens,
      cacheWriteInputTokens,
      totalInputTokens,
    };
  }

  function cloneCacheStats(stats: CacheStats): CacheStats {
    return { ...stats };
  }

  function addCacheStatsTotals(target: CacheStats, source: CacheStats): void {
    target.totalRequests += source.totalRequests;
    target.hitRequests += source.hitRequests;
    target.cachedInputTokens += source.cachedInputTokens;
    target.cacheWriteInputTokens += source.cacheWriteInputTokens;
    target.totalInputTokens += source.totalInputTokens;
  }

  function mergeCacheStatsForTotal(existing: CacheStats | undefined, incoming: CacheStats): CacheStats {
    if (!existing) return cloneCacheStats(incoming);
    if (incoming.day > existing.day) return cloneCacheStats(incoming);
    if (incoming.day < existing.day) return existing;
    addCacheStatsTotals(existing, incoming);
    return existing;
  }

  function parsePersistedRoutedModelRef(value: unknown): PersistedRoutedModelRef | undefined {
    const record = asRecord(value);
    const provider = record?.provider;
    const id = record?.id;
    const name = record?.name;
    if (!isNonEmptyString(provider) || !isNonEmptyString(id)) return undefined;

    return {
      provider: provider.trim(),
      id: id.trim(),
      name: isNonEmptyString(name) ? name.trim() : id.trim(),
    };
  }

  function routedModelRefToCacheModel(ref: PersistedRoutedModelRef): CacheModel {
    return {
      id: ref.id,
      name: ref.name ?? ref.id,
      provider: ref.provider,
      api: '',
      baseUrl: '',
    } as CacheModel;
  }

  function selectFooterStatsForModel(
    mode: FooterStatsMode,
    sessionHash: string | undefined,
    statsByModel: Record<string, CacheStats>,
    totalsByModel: Record<string, CacheStats>,
    model: { provider: string; id: string },
    processByModel: Record<string, CacheStats> = {},
  ): CacheStats | undefined {
    if (mode === 'total') return totalsByModel[modelKey(model)];
    if (mode === 'process') return processByModel[modelKey(model)];
    if (!sessionHash) return undefined;
    return statsByModel[makeSessionModelKey(sessionHash, model.provider, model.id)];
  }

  function buildExactRouterStatusEntry(
    sessionHash: string | undefined,
    statsByModel: Record<string, CacheStats>,
    lastRoutedModel: PersistedRoutedModelRef | undefined,
    totalsByModel: Record<string, CacheStats> = {},
    mode: FooterStatsMode = 'total',
    processByModel: Record<string, CacheStats> = {},
  ): { model: CacheModel; adapter: CacheProviderAdapter; stats: CacheStats } | undefined {
    if (!sessionHash || !lastRoutedModel) return undefined;

    const model = routedModelRefToCacheModel(lastRoutedModel);
    const adapter = selectAdapterForModel(model);
    if (!adapter) return undefined;

    return {
      model,
      adapter,
      stats:
        selectFooterStatsForModel(mode, sessionHash, statsByModel, totalsByModel, model, processByModel) ??
        emptyCacheStats(),
    };
  }

  function findBestRouterModelStats(
    mode: FooterStatsMode,
    sessionHash: string | undefined,
    statsByModel: Record<string, CacheStats>,
    totalsByModel: Record<string, CacheStats>,
    processByModel: Record<string, CacheStats> = {},
  ): { model: CacheModel; adapter: CacheProviderAdapter; stats: CacheStats } | undefined {
    const entries =
      mode === 'total'
        ? Object.entries(totalsByModel)
        : mode === 'process'
          ? Object.entries(processByModel)
          : sessionHash
            ? Object.entries(statsByModel)
                .filter(([key]) => key.startsWith(`${sessionHash}:`))
                .map(([key, stats]) => [key.slice(sessionHash.length + 1), stats] as const)
            : [];
    let best: { model: CacheModel; adapter: CacheProviderAdapter; stats: CacheStats; total: number } | undefined;

    for (const [modelKeyPart, stats] of entries) {
      const slashIdx = modelKeyPart.indexOf('/');
      if (slashIdx < 1 || slashIdx >= modelKeyPart.length - 1) continue;
      const model = routedModelRefToCacheModel({
        provider: modelKeyPart.slice(0, slashIdx),
        id: modelKeyPart.slice(slashIdx + 1),
      });
      const adapter = selectAdapterForModel(model);
      if (!adapter) continue;
      if (!best || stats.totalRequests > best.total) {
        best = { model, adapter, stats, total: stats.totalRequests };
      }
    }

    return best ? { model: best.model, adapter: best.adapter, stats: best.stats } : undefined;
  }

  function modelEpochPath(modelKeyValue: string): string {
    return join(SHARD_MODEL_EPOCH_DIR, `${sha256(modelKeyValue)}.json`);
  }

  function initialEpoch(scope: string): string {
    return `initial:${scope}`;
  }

  function parseEpochRecord(value: unknown): string | undefined {
    const record = asRecord(value);
    return record?.version === 1 && isNonEmptyString(record.epoch) ? record.epoch.trim() : undefined;
  }

  async function readEpochFile(path: string, fallback: string): Promise<string> {
    try {
      return parseEpochRecord(JSON.parse(getOrThrow(await fs.readTextFile(path, io)))) ?? fallback;
    } catch {
      return fallback;
    }
  }

  async function readGlobalStatsEpoch(): Promise<string> {
    return readEpochFile(SHARD_GLOBAL_EPOCH_PATH, initialEpoch('global'));
  }

  async function readModelStatsEpoch(modelKeyValue: string): Promise<string> {
    return readEpochFile(modelEpochPath(modelKeyValue), initialEpoch(`model:${modelKeyValue}`));
  }

  async function writeStatsEpoch(path: string, epoch: string): Promise<void> {
    await writeFileAtomic(
      fs,
      path,
      JSON.stringify({ version: 1, epoch, createdAt: Date.now() }, null, 2) + '\n',
      io,
      paths,
    );
    invalidateShard();
  }

  async function advanceGlobalStatsEpoch(): Promise<string> {
    const epoch = `${Date.now()}-${crypto.randomUUID()}`;
    await writeStatsEpoch(SHARD_GLOBAL_EPOCH_PATH, epoch);
    return epoch;
  }

  async function advanceModelStatsEpoch(modelKeyValue: string): Promise<string> {
    const epoch = `${Date.now()}-${crypto.randomUUID()}`;
    await writeStatsEpoch(modelEpochPath(modelKeyValue), epoch);
    return epoch;
  }

  function parsePersistedStatsShardV7(value: unknown): PersistedStatsShardV7 | undefined {
    const record = asRecord(value);
    const processRecord = asRecord(record?.process);
    const lifecycle = asRecord(record?.lifecycle);
    const rawModels = asRecord(record?.models);
    if (
      record?.version !== 7 ||
      record.kind !== 'pi-cache-optimizer-shard' ||
      !isNonEmptyString(record.instanceId) ||
      !isNonEmptyString(record.sessionHash) ||
      !processRecord ||
      !Number.isInteger(processRecord.pid) ||
      !Number.isInteger(processRecord.ppid) ||
      typeof processRecord.instanceStartedAt !== 'number' ||
      !lifecycle ||
      (lifecycle.state !== 'active' && lifecycle.state !== 'closed') ||
      typeof lifecycle.createdAt !== 'number' ||
      typeof lifecycle.updatedAt !== 'number' ||
      !isNonEmptyString(record.day) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(record.day) ||
      !isNonEmptyString(record.globalEpoch) ||
      !rawModels
    )
      return undefined;

    const models: PersistedStatsShardV7['models'] = {};
    for (const [key, rawEntry] of Object.entries(rawModels)) {
      const entry = asRecord(rawEntry);
      const stats = parseCacheStats(entry?.stats);
      if (
        !entry ||
        !stats ||
        !isNonEmptyString(entry.modelEpoch) ||
        !isNonEmptyString(entry.provider) ||
        !isNonEmptyString(entry.modelId) ||
        key !== `${entry.provider.trim()}/${entry.modelId.trim()}`
      )
        continue;
      models[key] = {
        modelEpoch: entry.modelEpoch.trim(),
        provider: entry.provider.trim(),
        modelId: entry.modelId.trim(),
        ...(isNonEmptyString(entry.modelName) ? { modelName: entry.modelName.trim() } : {}),
        ...(isNonEmptyString(entry.api) ? { api: entry.api.trim() } : {}),
        stats,
      };
    }

    const lastRoutedModel = parsePersistedRoutedModelRef(record.lastRoutedModel);
    return {
      version: 7,
      kind: 'pi-cache-optimizer-shard',
      instanceId: record.instanceId.trim(),
      sessionHash: record.sessionHash.trim(),
      process: {
        pid: Number(processRecord.pid),
        ppid: Number(processRecord.ppid),
        instanceStartedAt: processRecord.instanceStartedAt,
      },
      lifecycle: {
        state: lifecycle.state,
        createdAt: lifecycle.createdAt,
        updatedAt: lifecycle.updatedAt,
        ...(typeof lifecycle.closedAt === 'number' ? { closedAt: lifecycle.closedAt } : {}),
      },
      day: record.day,
      globalEpoch: record.globalEpoch.trim(),
      models,
      ...(lastRoutedModel ? { lastRoutedModel } : {}),
    };
  }

  async function writeStatsShardV7(path: string, shard: PersistedStatsShardV7): Promise<void> {
    await writeFileAtomic(fs, path, JSON.stringify(shard, null, 2) + '\n', io, paths);
    invalidateShard(path);
  }

  function scopeKey(directory: string) {
    return JSON.stringify([homeDirectory, workspaceRoot, STATE_DIR, directory]);
  }

  const shared = workspaceReader?.key === scopeKey(SHARD_FILES_DIR) ? workspaceReader : undefined;
  // Invalidate both the footer and maintenance views after a local write.
  function invalidateShard(path?: string, directory = SHARD_FILES_DIR) {
    if (directory === SHARD_FILES_DIR) shared?.invalidate(path);
    for (const reads of scopes.values()) {
      if (reads.directory !== directory) continue;
      delete reads.pending;
      if (path) reads.parsed.delete(path);
      else reads.parsed.clear();
    }
  }

  /** Entries of `directory`, or undefined when it does not exist. Entries removed while listing are skipped. */
  async function listDirectoryEntries(directory: string): Promise<DirectoryEntry[] | undefined> {
    const opened = await fs.openDirReader(directory, io);
    if (!opened.ok && opened.error.code === 'not_found') return undefined;
    const reader = getOrThrow(opened);
    try {
      const entries: DirectoryEntry[] = [];
      for (;;) {
        const page = getOrThrow(await reader.next(256, io));
        entries.push(...page.entries);
        if (page.done) return entries;
      }
    } finally {
      await reader.close(io);
    }
  }

  async function shardDirectoryStamp(timing: ShardTiming) {
    const info = await timedShardIO(timing, 'stat_ms', () => fs.fileInfo(SHARD_FILES_DIR, io));
    if (!info.ok) return info.error.code === 'not_found' ? 'missing' : undefined;
    return info.value.mtimeMs > 0 ? info.value.mtimeMs : undefined;
  }

  async function readValidStatsShardsV7(
    directory: string = SHARD_FILES_DIR,
    timing?: ShardTiming,
    countersOnly = false,
  ): Promise<PersistedStatsShardV7[]> {
    if (shared && countersOnly && directory === SHARD_FILES_DIR) return shared.read(timing);
    // Cache full lifecycle data once. Only project away empty shards at the footer boundary.
    const project = (items: PersistedStatsShardV7[]) =>
      countersOnly
        ? items.filter((item) => item.lastRoutedModel || Object.keys(item.models).length > 0)
        : items.slice();
    const key = scopeKey(directory);
    const reads: ShardReads = scopes.get(key) ?? { directory, parsed: new Map() };
    scopes.set(key, reads);
    if (reads.pending) return project(await reads.pending);
    const next = new Map<string, CachedShard>();
    const pending = loadShards(directory, reads.parsed, next, timing);
    reads.pending = pending;
    try {
      const shards = await pending;
      // A local write can detach an older scan while its reads are still in flight.
      if (reads.pending === pending) reads.parsed = next;
      return project(shards);
    } finally {
      if (reads.pending === pending) delete reads.pending;
    }
  }

  async function loadShards(
    directory: string,
    previous: Map<string, CachedShard>,
    next: Map<string, CachedShard>,
    timing?: ShardTiming,
  ) {
    const entries = await timedShardIO(timing, 'enumerate_ms', () => listDirectoryEntries(directory));
    if (!entries) return [];
    const shards: PersistedStatsShardV7[] = [];
    let cursor = 0;
    async function worker(files: DirectoryEntry[]) {
      while (cursor < files.length) {
        const index = cursor++;
        const { name, kind, mtimeMs } = files[index]!;
        if (!/^[0-9a-f-]+\.json$/i.test(name)) continue;
        const path = join(directory, name);
        try {
          if (kind !== 'file') continue;
          let cached = mtimeMs > 0 ? previous.get(path) : undefined;
          if (cached?.mtimeMs !== mtimeMs) {
            const parsed = await timedShardIO(timing, 'read_parse_ms', async () =>
              parsePersistedStatsShardV7(JSON.parse(getOrThrow(await fs.readTextFile(path, io)))),
            );
            const filenameInstanceId = name.slice(0, -'.json'.length);
            cached = { mtimeMs, shard: parsed?.instanceId === filenameInstanceId ? parsed : undefined };
          }
          // A platform without mtimes rereads every time rather than serving a stale shard.
          if (mtimeMs > 0) next.set(path, cached);
          if (cached.shard) shards[index] = cached.shard;
        } catch {
          // Ignore malformed or transiently unavailable shards. Atomic writers will
          // publish a complete replacement on the next successful update.
        }
      }
    }
    await Promise.all(Array.from({ length: 4 }, () => worker(entries)));
    return shards.filter(Boolean);
  }

  async function readStatsSnapshot(shards: PersistedStatsShardV7[], day: string = currentLocalDay()) {
    const globalEpoch = await readGlobalStatsEpoch();
    const modelEpochs = new Map<string, string>();
    const result: ShardAggregate = {
      bySession: {},
      totalsByModel: {},
      instancesBySession: {},
      instancesBySessionModel: {},
      sessionsByModel: {},
      instancesByModel: {},
      modelRefsByKey: {},
      lastRoutedModelBySession: {},
    };
    const routedUpdatedAt = new Map<string, number>();
    const modelRefUpdatedAt = new Map<string, number>();
    const modelSessions = new Map<string, Set<string>>();

    for (const shard of shards) {
      if (shard.day !== day || shard.globalEpoch !== globalEpoch) continue;
      let contributed = false;
      if (shard.lastRoutedModel && (routedUpdatedAt.get(shard.sessionHash) ?? -1) < shard.lifecycle.updatedAt) {
        routedUpdatedAt.set(shard.sessionHash, shard.lifecycle.updatedAt);
        result.lastRoutedModelBySession[shard.sessionHash] = shard.lastRoutedModel;
      }
      for (const [key, entry] of Object.entries(shard.models)) {
        let epoch = modelEpochs.get(key);
        if (!epoch) {
          epoch = await readModelStatsEpoch(key);
          modelEpochs.set(key, epoch);
        }
        if (entry.modelEpoch !== epoch || entry.stats.day !== day) continue;
        contributed = true;
        const sessionModels = (result.bySession[shard.sessionHash] ??= {});
        sessionModels[key] = mergeCacheStatsForTotal(sessionModels[key], entry.stats);
        result.totalsByModel[key] = mergeCacheStatsForTotal(result.totalsByModel[key], entry.stats);
        result.instancesByModel[key] = (result.instancesByModel[key] ?? 0) + 1;
        if ((modelRefUpdatedAt.get(key) ?? -1) < shard.lifecycle.updatedAt) {
          modelRefUpdatedAt.set(key, shard.lifecycle.updatedAt);
          result.modelRefsByKey[key] = {
            provider: entry.provider,
            id: entry.modelId,
            name: entry.modelName ?? entry.modelId,
          };
        }
        const sessionInstances = (result.instancesBySessionModel[shard.sessionHash] ??= {});
        sessionInstances[key] = (sessionInstances[key] ?? 0) + 1;
        const sessions = modelSessions.get(key) ?? new Set<string>();
        sessions.add(shard.sessionHash);
        modelSessions.set(key, sessions);
      }
      if (contributed) {
        result.instancesBySession[shard.sessionHash] = (result.instancesBySession[shard.sessionHash] ?? 0) + 1;
      }
    }
    for (const [key, sessions] of modelSessions) result.sessionsByModel[key] = sessions.size;
    return { aggregate: result, globalEpoch, modelEpochs };
  }

  async function aggregateStatsShardsV7(shards: PersistedStatsShardV7[], day?: string): Promise<ShardAggregate> {
    return (await readStatsSnapshot(shards, day)).aggregate;
  }

  async function removeLegacyStatsFiles(): Promise<void> {
    for (const path of [STATE_FILE_PATH, LEGACY_STATE_FILE_PATH]) {
      const removed = await fs.remove(path, { force: true }, io);
      if (!removed.ok) emitWarn(`${LOG_PREFIX}: failed to remove obsolete stats file ${path}`, removed.error);
    }
  }

  async function cleanupStatsShardsV7(
    now = Date.now(),
    directory: string = SHARD_FILES_DIR,
    timing?: ShardTiming,
  ): Promise<number> {
    const entries = await timedShardIO(timing, 'enumerate_ms', () => listDirectoryEntries(directory));
    if (!entries) return 0;
    const today = currentLocalDay();
    const parsedShards = scopes.get(scopeKey(directory))?.parsed;
    let removed = 0;
    for (const info of entries) {
      const { name } = info;
      const isShard = /^[0-9a-f-]+\.json$/i.test(name);
      const isTemp = name.endsWith('.tmp');
      if (!isShard && !isTemp) continue;
      const path = join(directory, name);
      try {
        if (info.kind !== 'file') continue;
        if (isTemp) {
          if (now - info.mtimeMs < SHARD_TEMP_RETENTION_MS) continue;
        } else {
          // Only skip known current shards. Always reread before deciding to delete.
          const cached = parsedShards?.get(path);
          const day =
            cached?.mtimeMs === info.mtimeMs
              ? cached.shard?.day
              : directory === SHARD_FILES_DIR
                ? shared?.currentDay?.(path, info.mtimeMs)
                : undefined;
          if (info.mtimeMs > 0 && day === today) continue;
          const parsed = await timedShardIO(timing, 'read_parse_ms', async () =>
            parsePersistedStatsShardV7(JSON.parse(getOrThrow(await fs.readTextFile(path, io)))),
          );
          if (parsed?.day === today) continue;
          const updatedAt = parsed?.lifecycle.updatedAt ?? info.mtimeMs;
          if (now - updatedAt < SHARD_RETENTION_MS) continue;
          if (parsed?.lifecycle.state === 'active' && isProcessAlive(parsed.process.pid)) continue;
        }
        getOrThrow(await fs.remove(path, undefined, io));
        invalidateShard(path, directory);
        removed += 1;
      } catch {
        // Best-effort maintenance must never block the extension.
      }
    }
    return removed;
  }

  /**
   * Best-effort cross-process maintenance. A non-recursive `createDir` claims the cleanup lock; if two
   * cleanups ever overlap, each only removes expired shards, so the lock bounds work rather than guarding
   * correctness.
   */
  async function maybeCleanupStatsShardsV7(now = Date.now(), timing?: ShardTiming): Promise<void> {
    getOrThrow(await fs.createDir(SHARD_MAINTENANCE_DIR, { recursive: true }, io));
    const marker = await timedShardIO(timing, 'stat_ms', () => fs.fileInfo(SHARD_CLEANUP_MARKER_PATH, io));
    if (marker.ok && now - marker.value.mtimeMs < SHARD_CLEANUP_INTERVAL_MS) return;

    const claimed = await fs.createDir(SHARD_CLEANUP_LOCK_PATH, { recursive: false }, io);
    if (!claimed.ok) {
      // Only an existing lock may be taken over; any other failure skips this cleanup.
      const lock = await timedShardIO(timing, 'stat_ms', () => fs.fileInfo(SHARD_CLEANUP_LOCK_PATH, io));
      if (!lock.ok || now - lock.value.mtimeMs <= SHARD_CLEANUP_LOCK_STALE_MS) return;
      const removed = await fs.remove(SHARD_CLEANUP_LOCK_PATH, { recursive: true, force: true }, io);
      if (!removed.ok || !(await fs.createDir(SHARD_CLEANUP_LOCK_PATH, { recursive: false }, io)).ok) return;
    }

    try {
      await cleanupStatsShardsV7(now, undefined, timing);
      await writeFileAtomic(fs, SHARD_CLEANUP_MARKER_PATH, `${now}\n`, io, paths);
    } finally {
      getOrThrow(await fs.remove(SHARD_CLEANUP_LOCK_PATH, { recursive: true, force: true }, io));
    }
  }

  function isExplicitPromptCacheRetentionUnsupportedApplicable(model: CacheModel): boolean {
    // A finalized assistant error with an explicit unsupported-parameter signal
    // proves that prompt_cache_retention reached this provider/model. Do not
    // require compat inherited from the active fallback model: router shells may
    // have no upstream compat metadata when no live routing registry is present.
    return isOpenAICompatibleApi(model.api) && !isOfficialOpenAIBaseUrl(model) && !isPiBuiltInLlamaCppModel(model);
  }

  function isJsonWhitespace(ch: string): boolean {
    return ch === ' ' || ch === '\n' || ch === '\r' || ch === '\t';
  }

  function readJsonStringLiteral(text: string, pos: number): { value: string; end: number } | undefined {
    if (text[pos] !== '"') return undefined;
    let i = pos + 1;
    let value = '';
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\') {
        const next = text[i + 1];
        if (next === undefined) return undefined;
        if (next === 'u') {
          const hex = text.slice(i + 2, i + 6);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
          value += String.fromCharCode(parseInt(hex, 16));
          i += 6;
        } else {
          if (next === 'n') value += '\n';
          else if (next === 't') value += '\t';
          else if (next === 'r') value += '\r';
          else if (next === 'b') value += '\b';
          else if (next === 'f') value += '\f';
          else value += next; // ", \\, / and lenient passthrough
          i += 2;
        }
        continue;
      }
      if (ch === '"') return { value, end: i + 1 };
      value += ch;
      i++;
    }
    return undefined;
  }

  function buildFixSuggestion(model: CacheModel): FixSuggestion | undefined {
    const missing = describeMissingCacheCompatForModel(model);
    if (missing.length === 0) return undefined;

    let compatKeys: Record<string, unknown> = {};

    if (isAdaptiveThinkingCompatApplicable(model)) {
      compatKeys = buildAdaptiveThinkingCompatSuggestion(missing);
    } else if (isDeepSeekCompatCheckApplicable(model)) {
      compatKeys = buildDeepSeekCompatSuggestion(missing);
    } else {
      compatKeys = buildSafeOpenAIProxyCompatSuggestion(missing);
    }

    if (Object.keys(compatKeys).length === 0) return undefined;

    const key = modelKey(model);
    const slashIdx = key.indexOf('/');
    const providerLabel = slashIdx > 0 ? key.slice(0, slashIdx) : key;

    return {
      providerLabel,
      modelId: model.id,
      compatKeys,
    };
  }

  function stripJsoncComments(text: string): string {
    const out: string[] = [];
    let i = 0;
    while (i < text.length) {
      const ch = text[i];

      if (ch === '"') {
        // String literal , copy byte-for-byte until the closing quote.
        // Escaped quotes/slashes must not be mistaken for comment delimiters.
        out.push(ch);
        i++;
        while (i < text.length) {
          const sc = text[i];
          out.push(sc);
          i++;
          if (sc === '\\' && i < text.length) {
            out.push(text[i]);
            i++;
          } else if (sc === '"') {
            break;
          }
        }
        continue;
      }

      if (ch === '/' && i + 1 < text.length && text[i + 1] === '/') {
        // Line comment , replace BOTH slashes and every comment byte with
        // spaces, but leave the newline to be copied by the normal path.
        out.push(' ', ' ');
        i += 2;
        while (i < text.length && text[i] !== '\n') {
          out.push(' ');
          i++;
        }
        continue;
      }

      if (ch === '/' && i + 1 < text.length && text[i + 1] === '*') {
        // Block comment , replace every byte with a space except newlines.
        // This deliberately preserves text.length and all structural offsets.
        out.push(' ', ' ');
        i += 2;
        while (i < text.length) {
          if (text[i] === '*' && i + 1 < text.length && text[i + 1] === '/') {
            out.push(' ', ' ');
            i += 2;
            break;
          }
          out.push(text[i] === '\n' ? '\n' : ' ');
          i++;
        }
        continue;
      }

      out.push(ch);
      i++;
    }
    return out.join('');
  }

  function stripJsoncTrailingCommas(text: string): string {
    const chars = text.split('');
    let i = 0;
    while (i < chars.length) {
      if (chars[i] === '"') {
        const str = readJsonStringLiteral(text, i);
        if (!str) break;
        i = str.end;
        continue;
      }

      if (chars[i] === ',') {
        let j = i + 1;
        while (j < chars.length && isJsonWhitespace(chars[j])) j++;
        if (chars[j] === '}' || chars[j] === ']') chars[i] = ' ';
      }
      i++;
    }
    return chars.join('');
  }

  function parseJsonc(text: string): unknown {
    return JSON.parse(stripJsoncTrailingCommas(stripJsoncComments(text)));
  }
  return {
    selectAdapterForModel,
    selectAdapterForAssistantMessage,
    notifyCacheCompatIfNeeded,
    buildFixSuggestion,
    hasMissingUsageFields,
    formatCacheStats,
    prefixFooterStatus,
    emptyCacheStats,
    addUsageToCacheStats,
    cloneCacheStats,
    selectFooterStatsForModel,
    findBestRouterModelStats,
    buildExactRouterStatusEntry,
    hashSessionId,
    footerReader: {
      key: scopeKey(SHARD_FILES_DIR),
      read: (timing?: ShardTiming) => readValidStatsShardsV7(undefined, timing, true),
      invalidate: (path?: string) => invalidateShard(path),
      currentDay: (path: string, mtimeMs: number) => {
        const cached = scopes.get(scopeKey(SHARD_FILES_DIR))?.parsed.get(path);
        return cached?.mtimeMs === mtimeMs ? cached.shard?.day : undefined;
      },
    } satisfies FooterReader,
    shardDirectoryStamp,
    readValidStatsShardsV7,
    aggregateStatsShardsV7,
    readStatsSnapshot,
    writeStatsShardV7,
    readGlobalStatsEpoch,
    readModelStatsEpoch,
    advanceGlobalStatsEpoch,
    advanceModelStatsEpoch,
    maybeCleanupStatsShardsV7,
    removeLegacyStatsFiles,
    createSerializedAsyncRunner: createSerialRunner,
    hasReasoningProtocolRejectionErrorMessage,
    isReasoningProtocolRejectionForModel,
    hasPromptCacheKeyUnsupportedErrorMessage,
    isPromptCacheKeyUnsupportedApplicable,
    hasPromptCacheRetentionUnsupportedErrorMessage,
    isExplicitPromptCacheRetentionUnsupportedApplicable,
    hasAnthropicCacheTtlOrderError,
    getPromptCacheRetentionUnsupportedHint,
    modelFromAssistantMessage,
    resolvePhysicalModel,
    consolidateDirectProviderStatsModel,
    footerStatsMode,
    currentLocalDay,
    modelKey,
    initialEpoch,
    parsePersistedStatsShardV7,
    cleanupStatsShardsV7,
    readEffectiveCompatConfig,
    refreshFileConfig,
    getCompat,
    SHARD_FILES_DIR,
    LOG_PREFIX,
  };
}
