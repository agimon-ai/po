import { useT, type OpenSettingsOptions } from '@agimon-ai/po-core/web';

import type { ReviewSettingsFeature } from '../../../../types/reviewSettings';
import { loadModelTierSummaries } from '../../_lib/modelTiers';
import { ReviewsSettingsView } from './ReviewsSettingsView';
import { StorySettingsView } from './StorySettingsView';
import { useReviewsSettings, type PanelRequest, type PanelState } from './useReviewsSettings';
import { useStorySettings } from './useStorySettings';

export interface ReviewsSettingsPanelProps extends PanelRequest {
  openSettings?: (section: string, options?: OpenSettingsOptions) => void;
}

function StoryPanel({
  panel,
  feature,
  onEditTiers,
}: {
  panel: PanelState;
  feature: ReviewSettingsFeature;
  onEditTiers?: () => void;
}) {
  const d = useStorySettings(panel, feature, useT(), onEditTiers);
  return <StorySettingsView d={d} />;
}
export function ReviewsSettingsPanel({ openSettings, ...props }: ReviewsSettingsPanelProps) {
  const panel = useReviewsSettings(props, loadModelTierSummaries);
  const onEditTiers = openSettings ? () => openSettings('providers', { anchor: 'po-features' }) : undefined;
  return (
    <ReviewsSettingsView
      {...panel}
      onEditTiers={onEditTiers}
      onChange={(change) => void panel.save(change)}
      renderStory={(feature) => <StoryPanel key="story" panel={panel} feature={feature} onEditTiers={onEditTiers} />}
    />
  );
}
