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
export type MutableEnv = Record<string, string | undefined>;

export type ModelIdentity = Pick<CacheModel, 'provider' | 'id'>;

export type UnknownRecord = Record<string, unknown>;

export type CacheProviderId = 'deepseek' | 'openai' | 'claude' | 'gemini';

export type FooterStatsMode = 'session' | 'total' | 'process';

export type FooterStatsModeSource = 'config' | 'env' | 'default';

export type PersistedCacheOptimizerConfigV1 = {
  version: 1;
  footerMode?: FooterStatsMode;
};

export type PersistedCacheOptimizerFeature =
  | 'promptRewrite'
  | 'virtualRewrite'
  | 'skillCompression'
  | 'openAICacheKey'
  | 'toolOrder';

export type PersistedCacheOptimizerConfigV2 = {
  version: 2;
  footerMode?: FooterStatsMode;
  promptCacheKey?: {
    omit?: string[];
  };
};

export type PersistedCacheOptimizerConfigV3 = {
  version: 2 | 3;
  footerMode?: FooterStatsMode;
  promptCacheKey?: { omit?: string[] };
  features?: Partial<Record<PersistedCacheOptimizerFeature, boolean>>;
};

export type PersistedCacheOptimizerConfig =
  | PersistedCacheOptimizerConfigV1
  | PersistedCacheOptimizerConfigV2
  | PersistedCacheOptimizerConfigV3;

export type CacheCompat = {
  supportsStore?: boolean;
  supportsDeveloperRole?: boolean;
  supportsReasoningEffort?: boolean;
  supportsUsageInStreaming?: boolean;
  supportsStrictMode?: boolean;
  maxTokensField?: 'max_completion_tokens' | 'max_tokens';
  sendSessionAffinityHeaders?: boolean;
  sessionAffinityFormat?: 'openai' | 'openai-nosession' | 'openrouter';
  supportsLongCacheRetention?: boolean;
  thinkingFormat?: string;
  requiresReasoningContentOnAssistantMessages?: boolean;
  cacheControlFormat?: string;
  forceAdaptiveThinking?: boolean;
  allowEmptySignature?: boolean;
  openRouterRouting?: UnknownRecord;
  vercelGatewayRouting?: UnknownRecord;
  chatTemplateKwargs?: UnknownRecord;
  chatTemplateArgs?: UnknownRecord;
};

export type CacheStats = {
  day: string;
  totalRequests: number;
  hitRequests: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  totalInputTokens: number;
};

export type PersistedRoutedModelRef = {
  provider: string;
  id: string;
  name?: string;
};

export type UsageSnapshot = {
  cacheRead: number;
  cacheWrite: number;
  totalInput: number;
};

export type PersistedStatsShardV7 = {
  version: 7;
  kind: 'pi-cache-optimizer-shard';
  instanceId: string;
  sessionHash: string;
  process: {
    pid: number;
    ppid: number;
    instanceStartedAt: number;
  };
  lifecycle: {
    state: 'active' | 'closed';
    createdAt: number;
    updatedAt: number;
    closedAt?: number;
  };
  day: string;
  globalEpoch: string;
  models: Record<
    string,
    {
      modelEpoch: string;
      provider: string;
      modelId: string;
      modelName?: string;
      api?: string;
      stats: CacheStats;
    }
  >;
  lastRoutedModel?: PersistedRoutedModelRef;
};

export type ShardAggregate = {
  bySession: Record<string, Record<string, CacheStats>>;
  totalsByModel: Record<string, CacheStats>;
  instancesBySession: Record<string, number>;
  instancesBySessionModel: Record<string, Record<string, number>>;
  sessionsByModel: Record<string, number>;
  instancesByModel: Record<string, number>;
  modelRefsByKey: Record<string, PersistedRoutedModelRef>;
  lastRoutedModelBySession: Record<string, PersistedRoutedModelRef>;
};

export type CacheProviderAdapter = {
  id: CacheProviderId;
  label: string;
  showCacheWrite?: boolean;
  matchesModel(model: CacheModel | undefined): boolean;
  matchesAssistantMessage(message: unknown, model: CacheModel | undefined): boolean;
  normalizeUsage(message: unknown): UsageSnapshot | undefined;
  warningText?(model: CacheModel): string | undefined;
};

export type ModelsConfigCache = {
  signature: string;
  value: unknown;
};

export type CompatAdvicePlacement = {
  providerLabel?: string;
  modelId?: string;
};

export interface FixSuggestion {
  providerLabel: string;
  modelId: string;
  compatKeys: Record<string, unknown>;
  /** Runtime-observed failures must never broaden a model-specific fix. */
  forceModelLevel?: boolean;
}
export interface CacheModel {
  provider: string;
  id: string;
  name: string;
  api: string;
  baseUrl: string;
  compat?: Readonly<Record<string, unknown>>;
}
