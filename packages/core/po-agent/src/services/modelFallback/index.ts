/**
 * Ordered model fallback: which models to try, which one is signed in, and which failures
 * justify trying the next one.
 *
 * DESIGN PATTERNS:
 * - Pure functions over model names and authenticated catalog snapshots. Scope policy
 *   belongs to the caller.
 *
 * AVOID:
 * - Retrying a different model on a tool failure; the model was never the problem and the
 *   retry reruns the whole task
 */

import type { CatalogModel, AvailableModelCandidate, ModelCandidateOptions, SelectAvailableModelOptions } from './type';

export type { ModelCandidateOptions, SelectAvailableModelOptions } from './type';

const identity = (model: string): string | undefined => model || undefined;

/**
 * The ordered, de-duplicated list of models to try: the primary first, then each declared
 * fallback. Empty and unresolvable names are skipped.
 */
export function buildModelCandidates(
  primaryModel: string | undefined,
  fallbackModels: readonly string[] | undefined,
  options?: ModelCandidateOptions,
): string[] {
  const normalize = options?.normalize ?? identity;
  const seen = new Set<string>();
  const candidates: string[] = [];
  const rawCandidates = [primaryModel, ...(fallbackModels ?? [])];
  for (let index = 0; index < rawCandidates.length; index++) {
    const raw = rawCandidates[index];
    if (!raw) continue;
    const normalized = normalize(raw.trim());
    if (!normalized || seen.has(normalized)) continue;
    if (index > 0) options?.onFallback?.(normalized);
    seen.add(normalized);
    candidates.push(normalized);
  }
  return candidates;
}

/**
 * The first primary or fallback candidate whose catalog identity is in `availableIds`.
 * Without a catalog the primary is returned unchanged, for callers that cannot list models.
 */
export function selectAvailableModel(
  primaryModel: string | undefined,
  fallbackModels: readonly string[] | undefined,
  availableIds: Iterable<string> | undefined,
  options?: SelectAvailableModelOptions,
): string | undefined {
  if (availableIds === undefined) return primaryModel;
  const available = new Set(availableIds);
  const baseModel = options?.baseModel ?? ((model: string) => model);
  for (const candidate of buildModelCandidates(primaryModel, fallbackModels, { normalize: options?.normalize })) {
    if (available.has(baseModel(candidate))) return candidate;
  }
  return undefined;
}

/** Why a model call failed, when the provider or model (not a tool or the input) was the cause. */
export type ModelFailureKind = 'auth' | 'billing' | 'rate_limit' | 'unavailable' | 'transient';

/**
 * Ordered: the first matching group wins. Specific billing signals come before rate limits because
 * some providers report an exhausted balance as HTTP 429 (`insufficient_quota`). Generic quota and
 * credit wording come after rate limits so "rate limit quota" stays a short cooldown.
 */
const MODEL_FAILURE_PATTERNS: readonly (readonly [ModelFailureKind, readonly RegExp[]])[] = [
  ['billing', [/insufficient_quota/i, /credit balance/i, /payment required/i, /\b402\b/, /billing/i]],
  ['rate_limit', [/rate\s*limit/i, /too many requests/i, /\b429\b/]],
  ['billing', [/quota/i, /credit/i]],
  ['auth', [/auth(?:entication)?/i, /unauthori[sz]ed/i, /forbidden/i, /api key/i, /token expired/i, /invalid key/i]],
  ['transient', [/overloaded/i, /service unavailable/i, /temporar(?:ily)? unavailable/i]],
  [
    'unavailable',
    [/provider.*unavailable/i, /model.*unavailable/i, /model.*disabled/i, /model.*not found/i, /unknown model/i],
  ],
  [
    'transient',
    [
      /connection refused/i,
      /fetch failed/i,
      /network error/i,
      /socket hang up/i,
      /stream ended without finish_reason/i,
      /upstream/i,
      /timed? out/i,
      /timeout/i,
      /\b502\b/,
      /\b503\b/,
      /\b504\b/,
      /cold.?start/i,
      /empty response/i,
      /no output/i,
      /model.*(?:load|fail|error)/i,
    ],
  ],
];

/**
 * Failures reported as `<tool> failed (exit N): ...` or `<tool> failed with exit code N` come
 * from a tool call inside the task, not from the provider or model, however network-flavored
 * their details read. Retrying a different model cannot fix them and would rerun the whole
 * task. Tool names include namespaced forms like `mcp.server/write`.
 */
const TOOL_FAILURE_PREFIX = /^[\w.:@/-]+ failed (?:(?:\(exit \d+\):)|(?:with exit code \d+))(?:\s|$)/i;

/**
 * The kind of provider or model failure in `error`, or undefined when another model cannot help
 * (tool failures, input errors, aborts, unrecognized text).
 */
export function classifyModelFailure(error: string | undefined): ModelFailureKind | undefined {
  if (!error) return undefined;
  if (TOOL_FAILURE_PREFIX.test(error.trim())) return undefined;
  for (const [kind, patterns] of MODEL_FAILURE_PATTERNS) {
    if (patterns.some((pattern) => pattern.test(error))) return kind;
  }
  return undefined;
}

/** Whether a failure came from the provider or model (auth, rate limit, outage), so another model may succeed. */
export function isRetryableModelFailure(error: string | undefined): boolean {
  return classifyModelFailure(error) !== undefined;
}

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
function thinkingSuffixLevel(model: string, separator: string): ThinkingLevel | undefined {
  return THINKING_LEVELS.find((level) => model.endsWith(`${separator}${level}`));
}

export function splitKnownThinkingSuffix(model: string): { baseModel: string; thinkingSuffix: string } {
  const level = thinkingSuffixLevel(model, ':');
  if (!level) return { baseModel: model, thinkingSuffix: '' };
  return { baseModel: model.slice(0, -(level.length + 1)), thinkingSuffix: `:${level}` };
}

/** Separates provider from id in a canonical model reference. */
export const PROVIDER_SEPARATOR = '/';

/**
 * Separators an unqualified query may use in place of `/`. Only accepted when
 * the leading segment names a provider that actually exists, so a model id
 * containing a dot is not mistaken for `provider.id`.
 */
const ALTERNATE_PROVIDER_SEPARATORS = [':', '.'];

/** Bounds for a trailing date stamp, wide enough to be permissive and narrow enough to reject version numbers. */
const MIN_DATE_STAMP_YEAR = 1900;
const MAX_DATE_STAMP_YEAR = 2099;
const MONTHS_PER_YEAR = 12;
const MAX_DAYS_PER_MONTH = 31;

/** `-2025-10-01` and `-20251001` respectively, anchored to the end of a segment. */
const DASHED_DATE_STAMP = /^(.*)-(\d{4})-(\d{2})-(\d{2})$/;
const COMPACT_DATE_STAMP = /^(.*)-(\d{4})(\d{2})(\d{2})$/;

/**
 * Normalize a model id or provider segment for fuzzy comparison: case-fold,
 * treat dots/underscores as dashes (so `4.5` matches `4-5`), and collapse
 * repeated separators. Pure.
 */
export function normalizeModelSegment(segment: string): string {
  return segment.toLowerCase().replace(/[._]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

function isPlausibleDateStamp(year: string, month: string, day: string): boolean {
  const yyyy = Number(year);
  const mm = Number(month);
  const dd = Number(day);
  return (
    yyyy >= MIN_DATE_STAMP_YEAR &&
    yyyy <= MAX_DATE_STAMP_YEAR &&
    mm >= 1 &&
    mm <= MONTHS_PER_YEAR &&
    dd >= 1 &&
    dd <= MAX_DAYS_PER_MONTH
  );
}

/** Drop a trailing date stamp (`-20251001` or `-2025-10-01`) so dated and undated ids match. Pure. */
function stripTrailingDateStamp(segment: string): string {
  const dashed = DASHED_DATE_STAMP.exec(segment);
  if (dashed && isPlausibleDateStamp(dashed[2], dashed[3], dashed[4])) return dashed[1];
  const compact = COMPACT_DATE_STAMP.exec(segment);
  if (compact && isPlausibleDateStamp(compact[2], compact[3], compact[4])) return compact[1];
  return segment;
}

function fuzzyMatches<T extends CatalogModel>(baseModel: string, availableModels: readonly T[]): T[] {
  let queryProvider: string | undefined;
  let queryIdRaw = baseModel;
  const slashIdx = baseModel.indexOf(PROVIDER_SEPARATOR);
  if (slashIdx !== -1) {
    queryProvider = normalizeModelSegment(baseModel.slice(0, slashIdx));
    queryIdRaw = baseModel.slice(slashIdx + 1);
  } else {
    for (const separator of ALTERNATE_PROVIDER_SEPARATORS) {
      const separatorIdx = baseModel.indexOf(separator);
      if (separatorIdx <= 0) continue;
      const providerPart = normalizeModelSegment(baseModel.slice(0, separatorIdx));
      if (!availableModels.some((entry) => normalizeModelSegment(entry.provider) === providerPart)) continue;
      queryProvider = providerPart;
      queryIdRaw = baseModel.slice(separatorIdx + 1);
      break;
    }
  }
  const queryId = normalizeModelSegment(queryIdRaw);
  const queryIdNoDate = stripTrailingDateStamp(queryId);

  return availableModels.filter((entry) => {
    const entryId = normalizeModelSegment(entry.id);
    if (entryId !== queryId && stripTrailingDateStamp(entryId) !== queryIdNoDate) return false;
    if (queryProvider !== undefined && normalizeModelSegment(entry.provider) !== queryProvider) return false;
    return true;
  });
}

function uniqueMatch<T extends CatalogModel>(matches: readonly T[], hint?: string): T | undefined {
  if (matches.length === 1) return matches[0];
  if (!hint) return undefined;
  const provider = normalizeModelSegment(hint);
  const preferred = matches.filter((entry) => normalizeModelSegment(entry.provider) === provider);
  return preferred.length === 1 ? preferred[0] : undefined;
}

function canonicalId(model: CatalogModel): string {
  return `${model.provider}${PROVIDER_SEPARATOR}${model.id}`;
}

export function fuzzyResolveModel(
  model: string,
  catalog: readonly CatalogModel[],
  preferredProvider?: string,
): string | undefined {
  const match = uniqueMatch(fuzzyMatches(model, catalog), preferredProvider);
  return match && canonicalId(match);
}

function matchingModels<T extends CatalogModel>(model: string, catalog: readonly T[]): T[] {
  const qualified = model.includes(PROVIDER_SEPARATOR);
  const exact = catalog.filter((entry) => (qualified ? canonicalId(entry) : entry.id) === model);
  return exact.length ? exact : fuzzyMatches(model, catalog);
}

/** Only entries in the host's authenticated snapshot can be returned. Ambiguity is not a suffix fallback. */
export function resolveAvailableModelCandidate<T extends CatalogModel>(
  candidate: AvailableModelCandidate,
  catalog: readonly T[],
) {
  const model = candidate.model.trim();
  if (!model) return undefined;
  let matches = matchingModels(model, catalog);
  let thinking = THINKING_LEVELS.find((level) => level === candidate.thinking);
  if (!matches.length) {
    thinking =
      thinkingSuffixLevel(model, ':') ?? (candidate.allowHyphenThinking ? thinkingSuffixLevel(model, '-') : undefined);
    if (!thinking) return undefined;
    const base = model.slice(0, -(thinking.length + 1));
    if (!base) return undefined;
    matches = matchingModels(base, catalog);
  }
  const modelInfo = uniqueMatch(matches, model.includes(PROVIDER_SEPARATOR) ? undefined : candidate.tool?.trim());
  if (!modelInfo) return undefined;
  return { canonicalId: canonicalId(modelInfo), thinking, modelInfo };
}

/** Retain the first candidate and its policy (including timeout) for each catalog identity. */
export function resolveAvailableModelCandidates<C extends AvailableModelCandidate, T extends CatalogModel>(
  candidates: readonly C[],
  catalog: readonly T[],
) {
  const seen = new Set<string>();
  const results = [];
  for (const candidate of candidates) {
    const resolved = resolveAvailableModelCandidate(candidate, catalog);
    if (!resolved || seen.has(resolved.canonicalId)) continue;
    seen.add(resolved.canonicalId);
    results.push({ ...resolved, candidate });
  }
  return results;
}

/** Team permits unresolved names for callers without a live catalog. */
export function resolveModelCandidate(
  model: string | undefined,
  catalog: readonly CatalogModel[] | undefined,
  preferredProvider?: string,
): string | undefined {
  if (!model) return undefined;
  if (!catalog?.length) return model;
  const resolved = resolveAvailableModelCandidate({ model, tool: preferredProvider }, catalog);
  if (!resolved) return model;
  return resolved.thinking ? `${resolved.canonicalId}:${resolved.thinking}` : resolved.canonicalId;
}
