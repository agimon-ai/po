import { useT, type RepositorySettingsPanelProps } from '@agimon-ai/po-core/web';
import { EmptyState } from '@agimon-ai/po-web-components';

import { ReviewsSettingsPanel } from '../../../../(frontend)/setting/_components/ReviewsSettingsPanel';
export function ReviewsRepositoryPanel({ repository, request, requestWithStepUp }: RepositorySettingsPanelProps) {
  const t = useT();
  return repository?.id ? (
    <ReviewsSettingsPanel
      key={repository.id}
      workspaceId={repository.id}
      request={request}
      requestWithStepUp={requestWithStepUp}
    />
  ) : (
    <EmptyState title={t('reviews.pick', 'Pick a repository to see its reviews.')} />
  );
}
