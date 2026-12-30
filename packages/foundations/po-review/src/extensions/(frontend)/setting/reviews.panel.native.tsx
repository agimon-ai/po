import { useT, defineSettingsPanel, type SettingsPanelProps } from '@agimon-ai/po-core/native';
import { EmptyState, LoadingState } from '@agimon-ai/po-native-components';
import { useEffect, useState } from 'react';

import type { ReviewSettingsFeature } from '../../../types/reviewSettings';
import { reviewSettings } from '../_lib/reviewSettings';
import { type WorkspaceRow, triggers } from './_components/storySettings';
import { StorySettingsView } from './_components/StorySettingsView.native';
import { useReviewsSettings, type PanelState } from './_components/useReviewsSettings';
import { useStorySettings } from './_components/useStorySettings';

function StoryPanel({
  panel,
  feature,
  listSessions,
}: {
  panel: PanelState;
  feature: ReviewSettingsFeature;
  listSessions: SettingsPanelProps['listSessions'];
}) {
  const controls = useStorySettings(panel, feature, useT());
  const [ids, select] = useState<string[]>();
  const [rows, update] = useState<WorkspaceRow[]>([]);
  const [failed, setFailed] = useState(false);
  const { request } = panel;
  function showWorkspaces() {
    const workspaces = listSessions?.().flatMap(({ workspaceId }) => (workspaceId?.trim() ? [workspaceId] : [])) ?? [];
    update(workspaces.map((name) => ({ name, details: 'Loading reviews…', chain: '' })));
    setFailed(false);
    select(workspaces);
  }
  useEffect(() => {
    if (!ids) return;
    const controller = new AbortController();
    const { signal } = controller;
    for (const name of ids) {
      function replace(details: string, chain: string) {
        if (!signal.aborted)
          update((current) => current.map((row) => (row.name === name ? { name, details, chain } : row)));
      }
      void reviewSettings(request, name, signal).then(
        (state) => {
          const story =
            state !== 'conflict' && state !== 'unavailable' && state.features.find((f) => f.descriptor.id === 'story');
          if (!story) return replace('Story review is unavailable', '');
          const { enabled, trigger, origins } = story.effective;
          replace(
            (enabled ? 'On' : 'Off') +
              ' · ' +
              origins.enabled +
              ' · ' +
              triggers[trigger === 'on-demand' ? 1 : 0] +
              ' · ' +
              (origins.trigger ?? 'default'),
            (story.resolvedDestinations?.join(' → ') || 'No available destinations') + ' · Reviewer: ' + origins.models,
          );
        },
        () => {
          if (!signal.aborted) {
            replace('Could not load reviews', '');
            setFailed(true);
          }
        },
      );
    }
    return () => controller.abort();
  }, [ids, request]);
  return (
    <StorySettingsView
      d={{
        ...controls,
        rows,
        showWorkspaces,
        readOnly: !!ids,
        retryRows: failed ? showWorkspaces : undefined,
        proceed: ids ? () => select(undefined) : controls.proceed,
      }}
    />
  );
}
function ReviewsPanel(props: SettingsPanelProps) {
  const t = useT();
  const panel = useReviewsSettings(props);
  if (panel.error === 'load')
    return (
      <EmptyState
        title={t('reviews.load', 'Could not load reviews')}
        action={{ label: t('reviews.tryAgain', 'Try again'), onAction: panel.onReload }}
      />
    );
  if (panel.error === 'unavailable') return <EmptyState title={t('reviews.none', 'No reviews available')} />;
  if (!panel.state) return <LoadingState label={t('reviews.loading', 'Loading reviews')} />;
  const feature = panel.state.features.find((f) => f.descriptor.id === 'story');
  if (!feature) return <EmptyState title={t('reviews.storyUnavailable', 'Story review is unavailable')} />;
  if (!panel.state.writable)
    return (
      <EmptyState
        title={t('reviews.readOnly', 'Reviews are read-only.')}
        action={{ label: t('reviews.reload', 'Reload'), onAction: panel.onReload }}
      />
    );
  return <StoryPanel panel={panel} feature={feature} listSessions={props.listSessions} />;
}
export default defineSettingsPanel({
  label: 'Reviews',
  detail: 'Choose when Po asks for a second opinion.',
  order: 150,
  component: ReviewsPanel,
});
