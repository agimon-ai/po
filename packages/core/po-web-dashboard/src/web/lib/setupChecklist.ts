import type { ProviderAuthSummary } from '../../types/auth';
import { MODEL_TIER_NAMES, type ModelTiersView } from '../../types/settings';

export function modelTiersReady(tiers: ModelTiersView): boolean {
  return MODEL_TIER_NAMES.every((tier) => tiers[tier].models.length > 0);
}

/** How long optional steps stay once the required ones are done, counted from first use. */
export const SETUP_CHECKLIST_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/** What the web setup checklist reads each time it opens; null while still reading. */
export interface SetupStatus {
  /** The connected model's provider, 'missing' with none connected, 'unknown' when the list is unreadable. */
  model: { provider: string } | 'missing' | 'unknown' | null;
  /** The person's name and whether Global settings owns it; undefined when this host keeps no profile. */
  /** Omit the step if the host cannot report its tiers. */
  tiersReady?: boolean | undefined;
  person: { name: string; synced: boolean } | undefined | null;
}

/** One getting-started line: whether it is done, and whether Po needs it before it can work. */
export interface SetupStep {
  done: boolean;
  required?: boolean;
}

/**
 * A model the person connected: signed in, or given a key. Pi reports an extension's own built-in key (a local
 * bridge registers a placeholder) as source `fallback`; that says nothing about whether the model answers.
 */
export function isConnectedModel(provider: ProviderAuthSummary): boolean {
  return (
    provider.kind !== 'po-feature' &&
    provider.authenticated !== undefined &&
    provider.authenticated.source !== 'fallback'
  );
}

/** The web checklist's lines: the model is required, and the name waits where the host keeps no profile. */
export function setupSteps({ model, person, tiersReady }: SetupStatus): SetupStep[] {
  return [
    { done: typeof model === 'object' && model !== null, required: true },
    ...(tiersReady === undefined ? [] : [{ done: tiersReady }]),
    ...(person === undefined ? [] : [{ done: person !== null && person.name !== '' }]),
  ];
}

/**
 * Shown until every step is done, or until the required ones are and the grace period since first use has passed.
 * Without a first use yet, only a missing required step shows it, so a returning person never sees it flash.
 */
export function setupChecklistVisible(
  steps: readonly SetupStep[],
  firstUseAt: number | undefined,
  now: number,
): boolean {
  if (steps.every((step) => step.done)) return false;
  if (steps.some((step) => step.required === true && !step.done)) return true;
  return firstUseAt !== undefined && now - firstUseAt < SETUP_CHECKLIST_GRACE_MS;
}

/** The earliest readable timestamp, such as the oldest session's creation; undefined with none. */
export function earliestTime(timestamps: Iterable<string>): number | undefined {
  let earliest: number | undefined;
  for (const value of timestamps) {
    const time = Date.parse(value);
    if (Number.isFinite(time) && (earliest === undefined || time < earliest)) earliest = time;
  }
  return earliest;
}
