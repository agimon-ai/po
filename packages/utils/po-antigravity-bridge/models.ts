// Register known Gemini models before connecting so a fresh Pi session can
// select them by ID, including when Team resolves a subagent's model.

import type { ThinkingLevelMap } from '@earendil-works/pi-ai';

import type { Config } from './config.js';

export const PROVIDER_ID = 'antigravity-bridge';
export const DEFAULT_MODEL_ID = 'default';
// Before the first ACP usage_update, the catalog needs conservative limits;
// set contextWindow/maxTokens in antigravity-bridge.json to change them.
const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 32_000;

export interface BridgeModel {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap: ThinkingLevelMap;
  input: Array<'text' | 'image'>;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  /** Po reads this: the bridge places the unstable prompt tail and entry index itself. */
  poPromptMetadata: true;
}

export interface SelectOption {
  value: string;
  name?: string;
}

/** Validate and normalize raw ACP or cached model select options, stripping extra fields. */
export function normalizeCatalogOptions(raw: unknown): SelectOption[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const normalized: SelectOption[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const rawValue = (entry as { value?: unknown }).value;
    const value = typeof rawValue === 'string' ? rawValue.trim() : '';
    if (!value || value === DEFAULT_MODEL_ID || seen.has(value)) continue;
    seen.add(value);
    const rawName = (entry as { name?: unknown }).name;
    const name = typeof rawName === 'string' ? rawName.trim() : '';
    normalized.push(name ? { value, name } : { value });
  }
  return normalized;
}

// NOTE: seed the list from known ACP IDs and merge the account's live catalog over
// them. ACP sometimes advertises a partial list, and replacing the seeds with it would
// drop a pinned model (a Team subagent's, say) until agy reports it again.
const STARTUP_MODELS: readonly SelectOption[] = [
  { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
  { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
  { value: 'gemini-helium', name: 'Gemini Helium' },
  { value: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator-g1-pro', name: 'Orchestrator (Argon)' },
];

type Cost = BridgeModel['cost'];
// NOTE: Gemini API list prices in USD per million tokens. Antigravity bills by plan, so this is the
// API-equivalent cost (Orchestrator models share their base model's price); models without a price cost
// zero. Set `cost` on a model in antigravity-bridge.json to change one.
const NEON_COST: Cost = { input: 3, output: 15, cacheRead: 0.15, cacheWrite: 0 };
const ARGON_COST: Cost = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 0 };
// https://ai.google.dev/gemini-api/docs/pricing#gemini-helium (standard, implicit caching only)
const HELIUM_COST: Cost = { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 };
const PRICES: Record<string, Cost> = {
  'gemini-helium': HELIUM_COST,
  'gemini-helium-low': HELIUM_COST,
  'gemini-helium-medium': HELIUM_COST,
  'gemini-helium-high': HELIUM_COST,
  'gemini-helium-xhigh': HELIUM_COST,
  'gemini-4-neon': NEON_COST,
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 },
  'gemini-4-argon': ARGON_COST,
  'gemini-pro-orchestrator-neon': NEON_COST,
  'gemini-pro-orchestrator-g1-pro': ARGON_COST,
};

export function costFor(config: Config, id: string): Cost {
  return (
    config.models?.find((entry) => entry.id === id)?.cost ??
    (Object.hasOwn(PRICES, id) ? PRICES[id] : undefined) ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  );
}
/** Select options of one config option, flattening groups. */
export function selectOptions(option: unknown): SelectOption[] {
  const raw = (option as { options?: unknown } | undefined)?.options;
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry: { value?: unknown; name?: unknown; options?: unknown }) =>
    Array.isArray(entry.options)
      ? selectOptions(entry)
      : typeof entry.value === 'string'
        ? [entry as SelectOption]
        : [],
  );
}

export function findConfigOption(configOptions: unknown, category: string): unknown {
  return Array.isArray(configOptions)
    ? configOptions.find(
        (option: { id?: unknown; category?: unknown }) => option.category === category || option.id === category,
      )
    : undefined;
}

// Pi hides extended thinking levels unless the model registers them explicitly.
// Antigravity supports xhigh via thought_level; thoughtLevelFor still checks the
// levels the selected model actually advertises.
const DEFAULT_THINKING_LEVEL_MAP: ThinkingLevelMap = { xhigh: 'xhigh' };

export function buildModels(config: Config, advertised?: SelectOption[]): BridgeModel[] {
  const make = (id: string, name?: string, contextWindow?: number, maxTokens?: number): BridgeModel => ({
    id,
    name: name ?? id,
    reasoning: true,
    thinkingLevelMap: { ...DEFAULT_THINKING_LEVEL_MAP },
    input: ['text', 'image'],
    cost: costFor(config, id),
    contextWindow: contextWindow ?? config.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
    maxTokens: maxTokens ?? config.maxTokens ?? DEFAULT_MAX_TOKENS,
    poPromptMetadata: true,
  });
  const models = new Map<string, BridgeModel>([
    [DEFAULT_MODEL_ID, make(DEFAULT_MODEL_ID, 'Antigravity (session default)')],
  ]);
  for (const option of [...STARTUP_MODELS, ...(advertised ?? [])])
    models.set(option.value, make(option.value, option.name));
  for (const entry of config.models ?? [])
    models.set(entry.id, make(entry.id, entry.name, entry.contextWindow, entry.maxTokens));
  return [...models.values()];
}

const THOUGHT_LEVEL: Record<string, string> = {
  off: 'low',
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'xhigh',
  max: 'xhigh',
};

/** Antigravity thought level for a Pi thinking level, if this model offers it. */
export function thoughtLevelFor(reasoning: string | undefined, option: unknown): string | undefined {
  const value = reasoning ? THOUGHT_LEVEL[reasoning] : undefined;
  return value && selectOptions(option).some((entry) => entry.value === value) ? value : undefined;
}
