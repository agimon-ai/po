import { PLAN_MODE_LIMITS } from '../../../constants/planModes';
import type {
  PlanModeDraft,
  PlanModeDraftErrors,
  PlanModeEntry,
  PlanModeScope,
  PlanModesView,
} from '../../../types/planModes';

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;

export const EMPTY_PLAN_MODE_DRAFT: PlanModeDraft = { id: '', label: '', description: '', brief: '' };

export function draftOf(mode: PlanModeEntry): PlanModeDraft {
  return { id: mode.id, label: mode.label, description: mode.description ?? '', brief: mode.brief };
}

/**
 * The fix for each field, said beside it, before anything is sent. The server checks again; this only
 * saves a round trip and keeps the person's words in place. Empty when the draft can be saved.
 */
export function planModeDraftErrors(draft: PlanModeDraft, t: Translate, existing = false): PlanModeDraftErrors {
  const errors: PlanModeDraftErrors = {};
  const id = draft.id.trim();
  if (!existing) {
    if (PLAN_MODE_LIMITS.reservedIds.includes(id))
      errors.id = t('plan.ui.modeIdBuiltIn', '{id} is built in. Pick another id, such as {id}-strict.', { id });
    else if (id && !PLAN_MODE_LIMITS.idPattern.test(id))
      errors.id = t(
        'plan.ui.modeIdInvalid',
        'Use lowercase letters, digits and dashes, starting with a letter, up to 32 characters.',
      );
  }
  if (draft.label.trim().length > PLAN_MODE_LIMITS.label)
    errors.label = t('plan.ui.modeLabelTooLong', 'Keep the label to {max} characters.', {
      max: PLAN_MODE_LIMITS.label,
    });
  if (draft.description.trim().length > PLAN_MODE_LIMITS.description)
    errors.description = t('plan.ui.modeDescriptionTooLong', 'Keep the description to {max} characters.', {
      max: PLAN_MODE_LIMITS.description,
    });
  if (new TextEncoder().encode(draft.brief.trim()).length > PLAN_MODE_LIMITS.brief)
    errors.brief = t('plan.ui.modeBriefTooLong', 'Keep the brief under 8 KB.');
  return errors;
}

/** The hash a write to this page's file presents: `''` while the workspace has no `.po/config.yaml`. */
export function layerHash(view: PlanModesView, scope: PlanModeScope): string {
  return (scope === 'host' ? view.host : view.workspace)?.hash ?? '';
}
