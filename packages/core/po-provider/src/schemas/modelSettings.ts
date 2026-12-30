/** Pi's thinking levels, kept local so this root never imports Pi; a type-equality test keeps them in step. */
export type PoThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** Background model tiers, lowest first. A consumer may escalate to a higher tier, never a lower one. */
export const PO_MODEL_TIER_NAMES = ['fast', 'standard', 'strong'] as const;
export type PoModelTier = (typeof PO_MODEL_TIER_NAMES)[number];
/** Most models one tier may list. */
export const PO_MODEL_TIER_MAX_MODELS = 8;

/** One tier: `provider/id` models in the order to try, each optionally suffixed `:level`, and the tier's effort. */
export interface PoModelTierSettings {
  readonly models: readonly string[];
  readonly thinking?: PoThinkingLevel;
}

/** The host's background model tiers. An absent or empty tier is skipped. */
export type PoModelTiers = Partial<Readonly<Record<PoModelTier, PoModelTierSettings>>>;

/** Host model defaults Po owns in its `config.yaml` `models` and `providers` roots. Never a credential. */
export interface PoModelSettings {
  /** `provider/id` sessions start on when they ask for none and no default tier has a usable model. */
  readonly default?: string;
  /** The tier new sessions start on: its first usable model, ahead of `default`. */
  readonly defaultTier?: PoModelTier;
  readonly thinking?: PoThinkingLevel;
  /** `provider/id` entries the pickers list first. */
  readonly pinned?: readonly string[];
  /** Background model tiers plugins fall back to after their own models. */
  readonly tiers?: PoModelTiers;
  /** Pi provider package sources (`npm:` or `git:`) loaded into every session. */
  readonly packages?: readonly string[];
}

export type ReadModelSettings = () => Promise<PoModelSettings>;

/** One model a new session may start on, in the order to try. */
export interface PoDefaultModelCandidate {
  readonly provider: string;
  readonly id: string;
  /** The entry's `:level` suffix, else the default tier's effort. Absent for `models.default`. */
  readonly thinking?: PoThinkingLevel;
  readonly source: 'tier' | 'default';
}

const THINKING_LEVEL_SET: ReadonlySet<string> = new Set<PoThinkingLevel>([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
]);

/** True for a tier name, so callers can validate untrusted input. */
export function isPoModelTier(value: unknown): value is PoModelTier {
  return typeof value === 'string' && (PO_MODEL_TIER_NAMES as readonly string[]).includes(value);
}

/**
 * The models new sessions try when they ask for none: the default tier's models in order (each with its
 * `:level` suffix or the tier's effort), then `default`. De-duplicated by `provider/id`, keeping the first.
 */
export function defaultModelCandidates(
  settings: Pick<PoModelSettings, 'default' | 'defaultTier' | 'tiers'>,
): PoDefaultModelCandidate[] {
  const result: PoDefaultModelCandidate[] = [];
  const seen = new Set<string>();
  const add = (raw: string, source: PoDefaultModelCandidate['source'], fallbackThinking?: PoThinkingLevel) => {
    const entry = raw.trim();
    const colon = entry.lastIndexOf(':');
    const suffix = colon > 0 ? entry.slice(colon + 1) : undefined;
    const known = suffix !== undefined && THINKING_LEVEL_SET.has(suffix);
    const base = known ? entry.slice(0, colon) : entry;
    const slash = base.indexOf('/');
    if (slash <= 0 || slash === base.length - 1 || seen.has(base)) return;
    seen.add(base);
    const thinking = known ? (suffix as PoThinkingLevel) : fallbackThinking;
    result.push({
      provider: base.slice(0, slash),
      id: base.slice(slash + 1),
      ...(thinking === undefined ? {} : { thinking }),
      source,
    });
  };
  const tier = settings.defaultTier === undefined ? undefined : settings.tiers?.[settings.defaultTier];
  for (const model of tier?.models ?? []) add(model, 'tier', tier?.thinking);
  if (settings.default !== undefined) add(settings.default, 'default');
  return result;
}

export interface BuiltinModelAddition {
  readonly providerId: string;
  readonly baseModelId: string;
  readonly id: string;
  readonly name: string;
}

/**
 * Built-in models newly released upstream before `@earendil-works/pi-ai` ships them in its generated catalog.
 * Cloned from `baseModelId` only when `id` is not already present, so upstream catalog updates take over cleanly.
 */
const GPT_6_2_ASTRA_ID = 'gpt-6.2-astra';
const GPT_6_3_ASTRA_ID = 'gpt-6.3-astra';
const GPT_6_3_ASTRA_NAME = 'GPT-6.3 Astra';

export const BUILTIN_MODEL_ADDITIONS: readonly BuiltinModelAddition[] = [
  { providerId: 'openai', baseModelId: GPT_6_2_ASTRA_ID, id: GPT_6_3_ASTRA_ID, name: GPT_6_3_ASTRA_NAME },
  { providerId: 'openai-codex', baseModelId: GPT_6_2_ASTRA_ID, id: GPT_6_3_ASTRA_ID, name: GPT_6_3_ASTRA_NAME },
];
