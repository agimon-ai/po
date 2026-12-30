import type { ModelFailureKind } from '@agimon-ai/po-agent/modelFallback';
/**
 * Host-wide background model tiers and the session service plugins use to pick a model.
 *
 * DESIGN PATTERNS:
 * - Plugins pass their own models first; the service falls back through the requested tier, then each
 *   higher tier, then the session model. Lower tiers are never used.
 * - One in-memory health cache per host remembers provider and model failures so a model with no credit
 *   is skipped during its cooldown instead of failing again.
 *
 * AVOID:
 * - Cooling a model down for a failure another model cannot fix (tool failures, oversized input, aborts)
 */
import type { PoModelTier, PoModelTiers, PoThinkingLevel } from '@agimon-ai/po-provider';

import { defineServiceContract } from './serverScope';

export type { ModelFailureKind, PoModelTier as ModelTier, PoModelTiers as ModelTiersConfig };
export { PO_MODEL_TIER_NAMES as MODEL_TIER_NAMES } from '@agimon-ai/po-provider';

export interface ModelSpec {
  /** `provider/id`, optionally suffixed `:level`. */
  readonly model: string;
  readonly thinking?: PoThinkingLevel;
}

export type ModelSource = { kind: 'own' } | { kind: 'tier'; tier: PoModelTier } | { kind: 'session' };

export interface ModelChoice {
  /** Canonical `provider/id` when the catalog knows it, without a thinking suffix. */
  readonly model: string;
  readonly thinking?: PoThinkingLevel;
  readonly source: ModelSource;
}

export interface ModelResolveRequest {
  /** The plugin asking, such as `po-review`. Keys telemetry and the selection cache. */
  readonly consumer: string;
  readonly tier: PoModelTier;
  /** The plugin's own models, tried first in this order. */
  readonly own?: readonly (string | ModelSpec)[];
  /** Only the plugin's own models: a documented pin. */
  readonly exclusive?: boolean;
  /** Whether the session model is the last fallback. Default `last`. */
  readonly session?: 'last' | 'never';
  /** A consumer filter over canonical `provider/id`. */
  readonly accept?: (model: string) => boolean;
  readonly signal?: AbortSignal;
}

export interface ModelSkip {
  readonly model: string;
  readonly kind: ModelFailureKind;
  /** Epoch milliseconds when the model may be tried again. */
  readonly until: number;
}

export interface ModelResolveResult {
  /** Healthy, available models in the order to try. */
  readonly choices: readonly ModelChoice[];
  /** Models left out because they are cooling down. */
  readonly skipped: readonly ModelSkip[];
}

export interface ModelAttempt {
  readonly model: string;
  readonly error?: string;
  readonly kind?: ModelFailureKind;
}

export interface ModelRunResult<T> {
  readonly value: T;
  readonly choice: ModelChoice;
  readonly attempts: readonly ModelAttempt[];
}

export type ModelOutcome = { ok: true } | { error: string; resetsAt?: number };

export interface ModelHealthEntry {
  /** `provider` for provider-wide failures, `provider/id` otherwise. */
  readonly key: string;
  readonly scope: 'provider' | 'model';
  readonly kind: ModelFailureKind;
  readonly until: number;
  /** The provider's error text, trimmed. */
  readonly error: string;
}

export interface ModelHealthSnapshot {
  readonly now: number;
  readonly entries: readonly ModelHealthEntry[];
}

export interface ModelTierService {
  tiers(): Promise<PoModelTiers>;
  resolve(request: ModelResolveRequest): Promise<ModelResolveResult>;
  /**
   * Try each choice in order. A failure with a known kind is recorded and the next choice is tried; any other
   * failure is thrown straight away. When every candidate is cooling down it throws ModelTierUnavailableError
   * without calling a model.
   */
  run<T>(
    request: ModelResolveRequest,
    attempt: (choice: ModelChoice, signal: AbortSignal) => Promise<T>,
  ): Promise<ModelRunResult<T>>;
  /** For callers that run the model themselves. */
  report(model: string, outcome: ModelOutcome): void;
  health(): ModelHealthSnapshot;
  /** "Try again now": forget a model's (and its provider's) failure, or every failure without an argument. */
  clearHealth(model?: string): void;
}

/** Every candidate is cooling down, or none is available; no model was called. */
export class ModelTierUnavailableError extends Error {
  readonly code = 'MODEL_TIER_UNAVAILABLE';
  constructor(
    readonly consumer: string,
    readonly tier: PoModelTier,
    readonly skipped: readonly ModelSkip[],
  ) {
    const next = skipped.length ? Math.min(...skipped.map((entry) => entry.until)) : undefined;
    super(
      skipped.length
        ? `No ${tier} model is available for ${consumer}: ${skipped
            .map((entry) => `${entry.model} (${entry.kind})`)
            .join(', ')} cooling down until ${new Date(next!).toISOString()}.`
        : `No ${tier} model is available for ${consumer}. Sign in to a provider or set Model tiers in Settings.`,
    );
    this.name = 'ModelTierUnavailableError';
  }
  /** Earliest epoch milliseconds a candidate may be tried again. */
  get retryAt(): number | undefined {
    return this.skipped.length ? Math.min(...this.skipped.map((entry) => entry.until)) : undefined;
  }
}

/** Host-wide memory of model and provider failures. */
export interface ModelHealth {
  /** The kind and end of a model's cooldown, or undefined when it may be tried. */
  check(model: string): ModelHealthEntry | undefined;
  /** Record an outcome. Returns the failure kind recorded, or undefined for a success or unknown failure. */
  report(model: string, outcome: ModelOutcome): ModelFailureKind | undefined;
  snapshot(): ModelHealthSnapshot;
  /** Forget one model and its provider, or everything. */
  clear(model?: string): void;
  /** Forget provider-wide failures: a credential change, login or logout. */
  clearProvider(provider?: string): void;
  /** Forget model-level unavailable failures after the catalog refreshes. */
  clearUnavailable(): void;
  /** Called after any change, for caches keyed on health. */
  onChange(listener: () => void): () => void;
}

export const PO_MODEL_HEALTH_SERVICE = 'po/model-health';

/** One per host, so a credit failure in one session spares every other session the same call. */
export const PO_MODEL_HEALTH_CONTRACT = defineServiceContract<ModelHealth>()(PO_MODEL_HEALTH_SERVICE, {
  scope: 'host',
  description: 'Remember model and provider failures host-wide so background work skips models cooling down.',
});

export const PO_MODEL_TIERS_SERVICE = 'po/model-tiers';

export const PO_MODEL_TIERS_CONTRACT = defineServiceContract<ModelTierService>()(PO_MODEL_TIERS_SERVICE, {
  scope: 'session',
  description:
    'Pick a background model: own models, then the tier and higher tiers, then the session model, skipping models that recently failed.',
});
