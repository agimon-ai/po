import {
  MODEL_CHOICE_THINKING_LEVELS,
  MODEL_CHOICE_TIERS,
  parseModelChoice,
  type ModelChoiceTier,
} from '@agimon-ai/po-core/web';

import type { Transport } from './reviewSettings';

const MODEL_TIERS_ROUTE = '/api/plugins/po/model-tiers';
const THINKING_SUFFIXES = new Set<string>(MODEL_CHOICE_THINKING_LEVELS);

/** Live summary for one background tier, compatible with both web and native ModelChoice. */
export interface ReviewModelTierSummary {
  readonly model?: string;
  readonly models: readonly string[];
  readonly thinking?: string;
}

/** Live summaries for the three background tiers, keyed by tier name. */
export type ReviewModelTierSummaries = Partial<Record<ModelChoiceTier, ReviewModelTierSummary>>;

export { toModelChoiceOptions, type ReviewModelChoiceOption } from './reviewSettings';
type Translate = (key: string, fallback: string) => string;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readBody(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return text === '' ? undefined : (JSON.parse(text) as unknown);
  } catch {
    return undefined;
  }
}

/** Strips a trailing `:level` thinking suffix when the suffix is a known thinking level. */
export function stripThinkingSuffix(value: string): string {
  const trimmed = value.trim();
  const colon = trimmed.lastIndexOf(':');
  if (colon <= 0) return trimmed;
  const suffix = trimmed.slice(colon + 1);
  return THINKING_SUFFIXES.has(suffix) ? trimmed.slice(0, colon) : trimmed;
}

/** Returns the normalized tier name when `value` is `fast`, `standard`, or `strong`. */
export function parseReviewTier(value: string | null | undefined): ModelChoiceTier | undefined {
  const parsed = parseModelChoice(value);
  return parsed?.kind === 'tier' ? parsed.tier : undefined;
}

/** Finds a catalog entry by exact id or by stripping a known `:level` suffix. */
export function findCatalogModel<T extends { readonly id: string }>(
  catalog: readonly T[] | undefined,
  value: string,
): T | undefined {
  if (!catalog) return undefined;
  const base = stripThinkingSuffix(value);
  return catalog.find((entry) => entry.id === value || entry.id === base);
}

function shortModelName(modelId: string, catalog?: readonly { readonly id: string; readonly name: string }[]): string {
  const known = findCatalogModel(catalog, modelId);
  if (known) return known.name;
  const base = stripThinkingSuffix(modelId);
  const slash = base.indexOf('/');
  return slash >= 0 && slash < base.length - 1 ? base.slice(slash + 1) : base;
}

/** Localized display label for a background tier. */
export function reviewTierLabel(tier: ModelChoiceTier, t: Translate): string {
  switch (tier) {
    case 'fast':
      return t('reviews.tier.fast', 'Fast');
    case 'standard':
      return t('reviews.tier.standard', 'Standard');
    case 'strong':
      return t('reviews.tier.strong', 'Strong');
  }
}

/** Formats `model · thinking` (or just `model`) for a tier's live summary. */
export function formatReviewTierSummary(
  tier: ModelChoiceTier,
  tiers: ReviewModelTierSummaries | undefined,
  catalog?: readonly { readonly id: string; readonly name: string }[],
): string | undefined {
  const entry = tiers?.[tier];
  const lead = entry?.model ?? entry?.models?.[0];
  const trimmed = lead?.trim();
  if (!trimmed) return undefined;
  const name = shortModelName(trimmed, catalog);
  const thinking = entry?.thinking?.trim();
  return thinking ? `${name} · ${thinking}` : name;
}

/** Each tier's lead model and thinking; an unreadable answer returns empty summaries rather than failing the page. */
export async function loadModelTierSummaries(
  request: Transport,
  signal?: AbortSignal,
): Promise<ReviewModelTierSummaries> {
  const init = signal ? { signal: signal as RequestInit['signal'] } : undefined;
  const response = await request(MODEL_TIERS_ROUTE, init).catch(() => undefined);
  const body = response?.ok ? await readBody(response) : undefined;
  if (!isRecord(body) || !isRecord(body.tiers)) return {};
  const summaries: ReviewModelTierSummaries = {};
  for (const tier of MODEL_CHOICE_TIERS) {
    const entry = body.tiers[tier];
    const rawModels =
      isRecord(entry) && Array.isArray(entry.models)
        ? entry.models
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
    const tierThinking = isRecord(entry) && typeof entry.thinking === 'string' ? entry.thinking.trim() : undefined;
    const first = rawModels[0] ?? '';
    if (first === '') {
      summaries[tier] = { models: [] };
      continue;
    }
    const colon = first.lastIndexOf(':');
    const suffix = colon > 0 ? first.slice(colon + 1) : undefined;
    const known = suffix !== undefined && THINKING_SUFFIXES.has(suffix);
    const model = known ? first.slice(0, colon) : first;
    const thinking = known ? suffix : tierThinking || undefined;
    summaries[tier] = {
      model,
      models: [model, ...rawModels.slice(1).map(stripThinkingSuffix)],
      ...(thinking ? { thinking } : {}),
    };
  }
  return summaries;
}
