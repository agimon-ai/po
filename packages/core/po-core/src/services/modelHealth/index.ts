/**
 * Host-wide memory of model and provider failures, so background work skips a model that just failed.
 *
 * DESIGN PATTERNS:
 * - Billing and auth failures mark the whole provider; other kinds mark one model.
 * - In memory only: a restart forgets every failure.
 *
 * AVOID:
 * - Recording a failure classifyModelFailure does not recognize; another model could not have helped
 */
import { classifyModelFailure, splitKnownThinkingSuffix } from '@agimon-ai/po-agent/modelFallback';

import type { ModelFailureKind, ModelHealth, ModelHealthEntry } from '../../schemas/modelTiers';

export type { ModelHealth };

const MINUTE = 60_000;

/** Cooldowns per failure kind, in milliseconds. */
export const MODEL_HEALTH_COOLDOWNS: Readonly<Record<ModelFailureKind, number>> = {
  billing: 15 * MINUTE,
  auth: 15 * MINUTE,
  unavailable: 10 * MINUTE,
  rate_limit: MINUTE,
  transient: 30_000,
};

/** Consecutive transient failures before a model cools down. */
export const TRANSIENT_FAILURES_BEFORE_COOLDOWN = 2;
const MAX_ERROR_LENGTH = 240;

const baseModel = (model: string): string => splitKnownThinkingSuffix(model.trim()).baseModel;
const providerOf = (model: string): string => {
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : model;
};

export function createModelHealth(options: { now?: () => number } = {}): ModelHealth {
  const now = options.now ?? Date.now;
  const entries = new Map<string, ModelHealthEntry>();
  const transientCounts = new Map<string, number>();
  const listeners = new Set<() => void>();
  const changed = () => {
    for (const listener of listeners) listener();
  };
  const live = (key: string): ModelHealthEntry | undefined => {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.until > now()) return entry;
    entries.delete(key);
    return undefined;
  };
  return {
    check(model) {
      const base = baseModel(model);
      return live(providerOf(base)) ?? live(base);
    },
    report(model, outcome) {
      const base = baseModel(model);
      if ('ok' in outcome) {
        transientCounts.delete(base);
        if (entries.delete(base)) changed();
        return undefined;
      }
      const kind = classifyModelFailure(outcome.error);
      if (!kind) return undefined;
      const error = outcome.error.trim().slice(0, MAX_ERROR_LENGTH);
      if (kind === 'transient') {
        const count = (transientCounts.get(base) ?? 0) + 1;
        transientCounts.set(base, count);
        if (count < TRANSIENT_FAILURES_BEFORE_COOLDOWN) return kind;
      }
      transientCounts.delete(base);
      const providerWide = kind === 'billing' || kind === 'auth';
      const key = providerWide ? providerOf(base) : base;
      const until =
        kind === 'rate_limit' && outcome.resetsAt !== undefined && outcome.resetsAt > now()
          ? outcome.resetsAt
          : now() + MODEL_HEALTH_COOLDOWNS[kind];
      entries.set(key, { key, scope: providerWide ? 'provider' : 'model', kind, until, error });
      changed();
      return kind;
    },
    snapshot() {
      const at = now();
      return {
        now: at,
        entries: [...entries.keys()].flatMap((key) => {
          const entry = live(key);
          return entry ? [entry] : [];
        }),
      };
    },
    clear(model) {
      if (model === undefined) {
        entries.clear();
        transientCounts.clear();
      } else {
        const base = baseModel(model);
        entries.delete(base);
        entries.delete(providerOf(base));
        transientCounts.delete(base);
      }
      changed();
    },
    clearProvider(provider) {
      for (const [key, entry] of entries)
        if (entry.scope === 'provider' && (provider === undefined || key === provider)) entries.delete(key);
      changed();
    },
    clearUnavailable() {
      for (const [key, entry] of entries) if (entry.kind === 'unavailable') entries.delete(key);
      changed();
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
