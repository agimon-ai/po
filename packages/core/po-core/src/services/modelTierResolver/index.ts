/**
 * The session's background model picker: own models, then the requested tier and each higher tier, then the
 * session model, skipping models the host health cache says are cooling down.
 *
 * DESIGN PATTERNS:
 * - Dependencies are injected (tier reader, catalog, session model, health, clock) so every rule is testable.
 * - A selection cache remembers the last model that succeeded per request and tries it first.
 *
 * AVOID:
 * - Falling back to a lower tier; a consumer that asked for `strong` never gets a `fast` model
 * - Retrying a different model on a failure classifyModelFailure does not recognize
 */
import {
  classifyModelFailure,
  resolveAvailableModelCandidate,
  splitKnownThinkingSuffix,
  THINKING_LEVELS,
  type CatalogModel,
} from '@agimon-ai/po-agent/modelFallback';
import { PO_MODEL_TIER_NAMES, type PoModelTier, type PoModelTiers, type PoThinkingLevel } from '@agimon-ai/po-provider';

import {
  ModelTierUnavailableError,
  type ModelAttempt,
  type ModelChoice,
  type ModelResolveRequest,
  type ModelSkip,
  type ModelSource,
  type ModelSpec,
  type ModelTierService,
} from '../../schemas/modelTiers';
import { createModelHealth, type ModelHealth } from '../modelHealth';

export interface ModelTierServiceOptions {
  /** The host's tiers; an absent reader means no tiers are set. */
  readonly readTiers?: () => Promise<PoModelTiers | undefined>;
  /** Signed-in models. Undefined (or a reader that throws) skips the availability check. */
  readonly availableModels?: () => Promise<readonly CatalogModel[] | undefined>;
  /** The session's current model as `provider/id`. */
  readonly sessionModel?: () => ModelSpec | undefined;
  /** The host's shared health cache; a private one when the host binds none. */
  readonly health?: ModelHealth;
  readonly record?: (event: string, attributes: Record<string, string | number | boolean>) => void;
}

interface Candidate {
  readonly model: string;
  readonly thinking?: PoThinkingLevel;
  readonly source: ModelSource;
}

const isThinking = (value: string | undefined): value is PoThinkingLevel =>
  value !== undefined && (THINKING_LEVELS as readonly string[]).includes(value);

/** An entry and its effort: an explicit `:level` suffix wins over the spec's or tier's effort. */
function candidate(
  entry: string | ModelSpec,
  source: ModelSource,
  fallbackThinking?: PoThinkingLevel,
): Candidate | undefined {
  const raw = typeof entry === 'string' ? entry : entry.model;
  const { baseModel, thinkingSuffix } = splitKnownThinkingSuffix(raw.trim());
  if (!baseModel) return undefined;
  const suffix = thinkingSuffix.slice(1);
  const thinking = isThinking(suffix)
    ? suffix
    : typeof entry === 'string'
      ? fallbackThinking
      : (entry.thinking ?? fallbackThinking);
  return { model: baseModel, ...(thinking === undefined ? {} : { thinking }), source };
}

/** The ordered candidate chain before availability and health, de-duplicated by model keeping the first. */
export function buildTierChain(request: ModelResolveRequest, tiers: PoModelTiers, session?: ModelSpec): Candidate[] {
  const chain: Candidate[] = [];
  for (const entry of request.own ?? []) {
    const next = candidate(entry, { kind: 'own' });
    if (next) chain.push(next);
  }
  if (!request.exclusive) {
    for (const tier of PO_MODEL_TIER_NAMES.slice(PO_MODEL_TIER_NAMES.indexOf(request.tier))) {
      const settings = tiers[tier];
      for (const entry of settings?.models ?? []) {
        const next = candidate(entry, { kind: 'tier', tier }, settings?.thinking);
        if (next) chain.push(next);
      }
    }
    if ((request.session ?? 'last') === 'last' && session) {
      const next = candidate(session, { kind: 'session' });
      if (next) chain.push(next);
    }
  }
  const seen = new Set<string>();
  return chain.filter((entry) => !seen.has(entry.model) && (seen.add(entry.model), true));
}

const sourceLabel = (source: ModelSource): string => (source.kind === 'tier' ? `tier:${source.tier}` : source.kind);
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const SAFE_ERROR_CODE =
  /\b(invalid_request_error|not_found_error|permission_error|request_too_large|api_error|server_error|context_length_exceeded|content_filter|model_not_found|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EPIPE)\b/;
const HTTP_STATUS = /(?:^|\bstatus(?: code)?[:= ]+|\bHTTP[:/ ]+|\()([45]\d{2})\b/i;

/** Names a failure by status and known code only. Raw provider text can carry credentials or prompt content. */
function safeFailureDetail(error: string): Record<string, string | number> {
  const status = HTTP_STATUS.exec(error)?.[1];
  const code = SAFE_ERROR_CODE.exec(error)?.[1];
  return {
    ...(status ? { 'model_tier.failure_status': Number(status) } : {}),
    ...(code ? { 'model_tier.failure_code': code } : {}),
  };
}

export function createModelTierService(options: ModelTierServiceOptions = {}): ModelTierService {
  const health = options.health ?? createModelHealth();
  const selections = new Map<string, string>();
  let tiersKey: string | undefined;
  const record = (event: string, attributes: Record<string, string | number | boolean>) => {
    try {
      options.record?.(event, attributes);
    } catch {
      // Telemetry never decides a model.
    }
  };
  const readTiers = async (): Promise<PoModelTiers> => {
    const tiers = (await options.readTiers?.().catch(() => undefined)) ?? {};
    const key = JSON.stringify(tiers);
    // A tier change makes every remembered selection stale.
    if (key !== tiersKey) {
      tiersKey = key;
      selections.clear();
    }
    return tiers;
  };
  const selectionKey = (request: ModelResolveRequest) =>
    JSON.stringify([
      request.consumer,
      request.tier,
      request.exclusive === true,
      (request.own ?? []).map((entry) => (typeof entry === 'string' ? entry : entry.model)),
    ]);
  const catalog = async () => {
    try {
      return await options.availableModels?.();
    } catch {
      return undefined;
    }
  };

  const resolve: ModelTierService['resolve'] = async (request) => {
    const tiers = await readTiers();
    const session = options.sessionModel?.();
    const models = await catalog();
    const choices: ModelChoice[] = [];
    const skipped: ModelSkip[] = [];
    const seen = new Set<string>();
    for (const entry of buildTierChain(request, tiers, session)) {
      let model = entry.model;
      let thinking = entry.thinking;
      if (models !== undefined && entry.source.kind !== 'session') {
        const resolved = resolveAvailableModelCandidate(
          { model: entry.model, ...(thinking === undefined ? {} : { thinking }) },
          models,
        );
        if (!resolved) continue;
        model = resolved.canonicalId;
        thinking = isThinking(resolved.thinking) ? resolved.thinking : thinking;
      }
      if (seen.has(model)) continue;
      seen.add(model);
      if (request.accept && !request.accept(model)) continue;
      const cooling = health.check(model);
      if (cooling) {
        skipped.push({ model, kind: cooling.kind, until: cooling.until });
        continue;
      }
      choices.push({ model, ...(thinking === undefined ? {} : { thinking }), source: entry.source });
    }
    const remembered = selections.get(selectionKey(request));
    const index = remembered === undefined ? -1 : choices.findIndex((choice) => choice.model === remembered);
    if (index > 0) choices.unshift(...choices.splice(index, 1));
    if (skipped.length > 0)
      record('model_tier.skipped', {
        'model_tier.consumer': request.consumer,
        'model_tier.tier': request.tier,
        'model_tier.skipped': skipped.map((entry) => `${entry.model}:${entry.kind}`).join(','),
      });
    return { choices, skipped };
  };

  const report: ModelTierService['report'] = (model, outcome) => {
    const kind = health.report(model, outcome);
    if ('ok' in outcome) return;
    record('model_tier.failure', {
      'model_tier.model': model,
      'model_tier.failure_kind': kind ?? 'unrecognized',
      ...safeFailureDetail(outcome.error),
    });
  };

  return {
    tiers: readTiers,
    resolve,
    async run(request, attempt) {
      const { choices, skipped } = await resolve(request);
      if (choices.length === 0) throw new ModelTierUnavailableError(request.consumer, request.tier, skipped);
      const attempts: ModelAttempt[] = [];
      const signal = request.signal ?? new AbortController().signal;
      let lastError: unknown;
      for (const choice of choices) {
        signal.throwIfAborted();
        // An earlier attempt may have cooled this model's provider down (a billing failure marks all its models).
        if (attempts.length > 0 && health.check(choice.model)) continue;
        try {
          const value = await attempt(choice, signal);
          health.report(choice.model, { ok: true });
          selections.set(selectionKey(request), choice.model);
          attempts.push({ model: choice.model });
          record('model_tier.selected', {
            'model_tier.consumer': request.consumer,
            'model_tier.tier': request.tier,
            'model_tier.source': sourceLabel(choice.source),
            'model_tier.model': choice.model,
            'model_tier.attempts': attempts.length,
          });
          return { value, choice, attempts };
        } catch (error) {
          if (signal.aborted) throw error;
          const text = errorText(error);
          const kind = classifyModelFailure(text);
          if (!kind) throw error;
          attempts.push({ model: choice.model, error: text, kind });
          report(choice.model, { error: text });
          lastError = error;
        }
      }
      throw lastError;
    },
    report,
    health: () => health.snapshot(),
    clearHealth: (model) => {
      health.clear(model);
      selections.clear();
    },
  };
}

export type { PoModelTier };
