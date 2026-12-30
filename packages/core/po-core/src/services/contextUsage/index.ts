import type { Usage } from '@earendil-works/pi-ai';

/**
 * How much of the model's window a conversation currently occupies.
 *
 * Occupancy is the last assistant turn's non-output tokens: input plus both
 * cache halves. Output tokens are already counted inside the next request's
 * input, so adding them would report the tail of the conversation twice.
 *
 * Two callers need this number and they reach it differently. The cockpit reads
 * the branch on demand; the Pi extension bridge tracks it from the message the
 * harness just finished. Both have to agree on what "context tokens" means, so
 * the definition lives here rather than at either call site.
 */
export interface ContextUsage {
  /** Null while unknown: no assistant message has been measured against the current context yet. */
  tokens: number | null;
  contextWindow: number;
  contextWindowSource?: 'runtime' | 'registered';
  percent: number | null;
}

export function contextTokensOf(usage: Usage | undefined, provider?: string): number | null {
  if (!usage) return null;
  // ponytail: only this bridge overloads totalTokens; use explicit occupancy metadata if another provider needs it.
  const bridge = provider === 'antigravity-bridge';
  if (bridge && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) return usage.totalTokens;
  const parts = [usage.input, usage.cacheRead, usage.cacheWrite];
  if (!parts.every((value) => Number.isFinite(value) && value >= 0)) return null;
  const tokens = usage.input + usage.cacheRead + usage.cacheWrite;
  return !Number.isFinite(tokens) || (bridge && tokens === 0) ? null : tokens;
}

export type ServedWindow = { provider: string; model: string; limit: number };

export function servedWindowOf(message: { provider?: unknown; model?: unknown; usage?: unknown }): ServedWindow | null {
  const { provider, model, usage } = message;
  const limit = (usage as { contextWindow?: unknown } | undefined)?.contextWindow;
  if (
    (provider !== 'antigravity-bridge' && provider !== 'claude-bridge') ||
    typeof model !== 'string' ||
    !model ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit <= 0
  )
    return null;
  return { provider, model, limit };
}

/** Undefined when the active model declares no window, the one case where no ratio exists. */
export function contextUsageOf(
  tokens: number | null,
  contextWindow: number | undefined,
  served?: ServedWindow | null,
  selected?: { provider: string; id: string },
): ContextUsage | undefined {
  const live = served && selected && served.provider === selected.provider && served.model === selected.id;
  if (live) contextWindow = served.limit;
  if (contextWindow === undefined) return undefined;
  return {
    ...(live ? { contextWindowSource: 'runtime' as const } : {}),
    tokens,
    contextWindow,
    percent: tokens === null ? null : Math.round((tokens / contextWindow) * 100),
  };
}
