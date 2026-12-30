import type { SettingsFieldContribution } from '@agimon-ai/po-core/web';

import type { ModelTiersView, SettingsFileScope, SettingsValueView, SettingsWriteRequest } from '../../types/settings';

/**
 * What a settings page does with pending edits, kept out of the component so it
 * can be checked without a browser.
 *
 * The rules that matter are all here: a field is only editable at a scope the
 * key is actually read from, a cleared field removes the key rather than
 * writing an empty value the parser rejects, and numeric drafts retain their
 * type when the page combines these edits into one atomic save.
 */

const KEY_SEPARATOR = '.';

export function settingsKeyOf(field: SettingsFieldContribution): string {
  return field.keyPath.join(KEY_SEPARATOR);
}

/** The thinking key a 'model' field saves beside its model key, or nothing. */
export function settingsThinkingKeyOf(field: SettingsFieldContribution): string | undefined {
  return field.kind === 'model' && field.thinkingKeyPath !== undefined
    ? field.thinkingKeyPath.join(KEY_SEPARATOR)
    : undefined;
}

/** Every config key a field reads and writes: its own, then a model field's thinking key. */
export function settingsFieldKeys(field: SettingsFieldContribution): string[] {
  const thinking = settingsThinkingKeyOf(field);
  return thinking === undefined ? [settingsKeyOf(field)] : [settingsKeyOf(field), thinking];
}

/** Whether any key the field writes has a pending edit. */
export function settingsFieldDirty(
  field: SettingsFieldContribution,
  drafts: Readonly<Record<string, string | null>>,
): boolean {
  return settingsFieldKeys(field).some((key) => key in drafts);
}

/**
 * The drafts after a Model choice edit. Both keys move together so a save lands
 * them in one write: a tier clears thinking, Custom writes its level or clears
 * it, a reset (null) clears both, and undefined drops both pending edits.
 */
export function modelChoiceDrafts(
  field: SettingsFieldContribution,
  drafts: Readonly<Record<string, string | null>>,
  choice: { model: string | null; thinking: string | null } | null | undefined,
): Record<string, string | null> {
  const next = { ...drafts };
  if (choice === undefined) {
    for (const key of settingsFieldKeys(field)) delete next[key];
    return next;
  }
  next[settingsKeyOf(field)] = choice?.model ?? null;
  const thinkingKey = settingsThinkingKeyOf(field);
  if (thinkingKey !== undefined) next[thinkingKey] = choice?.model ? choice.thinking : null;
  return next;
}

/** Why a field cannot be edited at the selected scope, or nothing. */
export function settingsLockedReason(
  view: SettingsValueView | undefined,
  scope: SettingsFileScope,
): string | undefined {
  if (view === undefined || view.scope === 'both' || view.scope === scope) return undefined;
  // User-facing copy keeps 'host' until the copy pass; the value is the host tier.
  return view.scope === 'host' ? 'host only' : 'repository only';
}

export interface PlannedWritesInput {
  fields: readonly SettingsFieldContribution[];
  /** Pending edits by dotted key; null clears the key. */
  drafts: Readonly<Record<string, string | null>>;
  scope: SettingsFileScope;
  repoRoot: string;
  /** The target file's hash when the page last read it. */
  startingHash: string;
}

/**
 * The typed edits a save combines into one request with the file's read hash.
 * Keeping contribution order makes the result predictable for callers.
 */
export function plannedSettingsWrites(input: PlannedWritesInput): SettingsWriteRequest[] {
  return input.fields.flatMap((field) =>
    settingsFieldKeys(field)
      .filter((key) => key in input.drafts)
      .map((key) => {
        const draft = input.drafts[key] ?? null;
        const own = key === settingsKeyOf(field);
        const numeric =
          own && field.kind === 'number' && draft !== null && draft.trim() !== '' ? Number(draft) : undefined;
        return {
          repoRoot: input.repoRoot,
          scope: input.scope,
          keyPath: own ? field.keyPath : (field.thinkingKeyPath ?? field.keyPath),
          value: numeric !== undefined && Number.isFinite(numeric) ? numeric : draft,
          expectedHash: input.startingHash,
        };
      }),
  );
}

/** Whether a save can be attempted at all: something changed, and it can land somewhere. */
export function canSaveSettings(input: { dirty: number; scope: SettingsFileScope; repoRoot: string }): boolean {
  if (input.dirty === 0) return false;
  // A repository write needs a repository; a host one never does.
  return input.scope === 'host' || input.repoRoot !== '';
}

const THINKING_SUFFIXES = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * What each tier runs now, for the Model choice rows: the tier's first model without
 * its `:level` suffix, and that suffix or the tier-wide thinking. An empty tier shows nothing.
 */
export function modelChoiceTiersFrom(
  view: ModelTiersView | undefined,
): Partial<Record<keyof ModelTiersView, { model?: string; thinking?: string }>> {
  if (view === undefined) return {};
  const summaries: Partial<Record<keyof ModelTiersView, { model?: string; thinking?: string }>> = {};
  for (const tier of Object.keys(view) as (keyof ModelTiersView)[]) {
    const first = view[tier]?.models[0]?.trim();
    if (!first) {
      summaries[tier] = {};
      continue;
    }
    const colon = first.lastIndexOf(':');
    const suffix = colon > 0 ? first.slice(colon + 1) : undefined;
    const known = suffix !== undefined && THINKING_SUFFIXES.has(suffix);
    const thinking = known ? suffix : view[tier]?.thinking;
    summaries[tier] = {
      model: known ? first.slice(0, colon) : first,
      ...(thinking === undefined ? {} : { thinking }),
    };
  }
  return summaries;
}
