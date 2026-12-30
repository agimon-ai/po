import { useEffect, useMemo, useState } from 'react';

import type {
  ReviewSettingsEffective,
  ReviewSettingsFeature,
  ReviewSettingsPreview,
  ReviewSettingsPreviewRequest as Draft,
} from '../../../../types/reviewSettings';
import { toModelChoiceOptions } from '../../_lib/reviewSettings';
import { previewStory } from '../../_lib/reviewSettings';
import type { StoryControls } from './storySettings';
import type { PanelState } from './useReviewsSettings';

function values({ enabled, trigger, models, fallbackModels }: ReviewSettingsEffective): Draft {
  return { enabled, trigger: trigger ?? 'artifact', models, fallbackModels: fallbackModels ?? [] };
}
export function useStorySettings(
  panel: PanelState,
  feature: ReviewSettingsFeature,
  t: NonNullable<StoryControls['translate']>,
  onEditTiers?: () => void,
): StoryControls {
  const { state, request, catalog, tiers, catalogError, saving, error } = panel;
  const readOnly = state?.scope !== 'host' || !state.writable;
  const [edit, setEdit] = useState<Draft | 'reset'>();
  const [result, setResult] = useState<'saved' | 'conflict'>();
  const [attempt, retry] = useState(0);
  // Identity binds a response to both the staged draft and the particular host snapshot.
  const check = useMemo(
    () => ({
      draft:
        edit === 'reset'
          ? {
              enabled: feature.inherited.enabled,
              trigger: feature.inherited.trigger ?? 'artifact',
              models: feature.inherited.models,
              fallbackModels: feature.effective.fallbackModels ?? [],
            }
          : (edit ?? values(feature.effective)),
      attempt,
      feature,
    }),
    [edit, feature, attempt],
  );
  const [answer, setAnswer] = useState<{ check: typeof check; policy?: ReviewSettingsPreview }>();
  useEffect(() => {
    if (readOnly) return;
    const controller = new AbortController();
    const { signal } = controller;
    void previewStory(request, check.draft, signal).then(
      (policy) => {
        if (!signal.aborted) setAnswer({ check, policy });
      },
      () => {
        if (!signal.aborted) setAnswer({ check });
      },
    );
    return () => controller.abort();
  }, [request, check, readOnly]);
  const draft = readOnly ? values(feature.effective) : check.draft;
  const { enabled, trigger, models } = draft;
  const policy = !panel.stale && !readOnly && answer?.check === check ? answer.policy : undefined;
  const checking = !readOnly && answer?.check !== check;
  const busy = saving || checking || (!catalog && !catalogError) || error === 'conflict';
  const visionModels = useMemo(() => toModelChoiceOptions((catalog ?? []).filter((m) => m.vision)), [catalog]);
  const missing = !catalog?.some((m) => m.vision);
  const reviewer = models[0] ?? null;
  const destinations = readOnly ? feature.resolvedDestinations : policy?.resolvedDestinations;
  const offline = destinations !== undefined && destinations.length === 0;
  const blocked = readOnly || !policy || (enabled && (offline || missing));
  const inherited = edit === 'reset' || (!edit && Object.keys(feature.local).length === 0);
  const origins = feature.effective.origins;
  const reconfirm =
    result === 'conflict' ||
    feature.consentStatus === 'needs-confirmation' ||
    (!edit &&
      enabled &&
      !!policy &&
      feature.consentStatus === 'confirmed' &&
      policy.resolvedDestinations.some((id, index) => id !== feature.resolvedDestinations?.[index]));
  function stage(next: Draft | 'reset') {
    if (readOnly || busy) return;
    setResult(undefined);
    setEdit(next);
  }
  function progress() {
    if (saving) return 'Saving changes…';
    if (checking) return 'Checking which models can receive images…';
    if (!readOnly && !policy) return 'Could not check destinations. Your draft is still here. Try again before saving.';
    if (error === 'save') return 'Could not save. Check your connection and permissions, then try saving again.';
    if (result === 'conflict')
      return t('reviews.story.drift', 'Settings or destinations changed. Confirm the new order below.');
    if (edit === 'reset') return 'Defaults restored in this draft. Save to clear overrides.';
    if (reconfirm) return 'Reviews paused. Confirm destinations before sending more frames.';
    if (!enabled && !readOnly)
      return edit
        ? 'Saving stops reviews in all workspaces on this computer.'
        : 'Off. No story frames leave this computer for review.';
    return undefined;
  }
  const message = [
    (policy?.interactionCoverage ?? feature.interactionCoverage) !== 'supported' &&
      t('reviews.story.unsupported', 'Static frames only. Interaction review is unavailable on this computer.'),
    progress(),
    !checking &&
      (catalogError
        ? 'Could not load models. Try again.'
        : missing
          ? 'No connected model accepts images. Connect a vision model in Providers, then check again.'
          : offline && 'A reviewer is unavailable. Replace it or turn off Story review.'),
    readOnly && 'Reviewer: ' + origins.models,
  ]
    .filter(Boolean)
    .join(' ');
  return {
    translate: t,
    scope: state?.scope === 'workspace' ? 'Repository · Read-only' : 'This computer',
    previewError: !checking && !policy && !readOnly,
    timingInherited: inherited || (!edit && !feature.local.trigger),
    message,
    readOnly,
    enabled,
    trigger: trigger === 'artifact' ? 0 : 1,
    reviewer,
    tiers,
    models: visionModels,
    busy,
    blocked,
    missing,
    offline,
    inherited,
    status: (enabled ? 'On' : 'Off') + ' · ' + origins.enabled,
    timingHint: 'Source: ' + (origins.trigger ?? 'default'),
    saved: !edit && !reconfirm && !checking && !!policy && !offline && !missing,
    disclosure:
      enabled && !offline && destinations
        ? t('reviews.story.recipients', 'Story frames and guidelines will be sent to: ') +
          destinations.join(' → ') +
          '.'
        : undefined,
    action: !enabled
      ? t('reviews.story.save', 'Save changes')
      : reconfirm
        ? t('reviews.story.confirm', 'Confirm destinations')
        : t('reviews.story.enable', 'Save and enable'),
    rows: [],
    showWorkspaces: () => {},
    proceed: () => {
      if (!busy) {
        if (panel.stale) void panel.refreshConflict();
        void panel.refreshCatalog();
        retry((n) => n + 1);
      }
    },
    setReviewer: (model) => stage({ ...draft, models: model ? [model] : [] }),
    onEditTiers,
    setEnabled: (value) => stage({ ...draft, enabled: value }),
    setTrigger: (i) => stage({ ...draft, trigger: i ? 'on-demand' : 'artifact' }),
    reset: () => stage('reset'),
    save: async () => {
      if (blocked || busy || !policy) return;
      const change =
        edit === 'reset'
          ? { enabled: null, models: null, trigger: null }
          : { enabled: draft.enabled, trigger: draft.trigger, models: draft.models };
      const next = await panel.save({ id: 'story', ...change }, policy.draftPolicyRevision);
      if (next === 'saved') setEdit(undefined);
      if (next === 'conflict' && !edit) setEdit(draft);
      setResult(next);
    },
  };
}
