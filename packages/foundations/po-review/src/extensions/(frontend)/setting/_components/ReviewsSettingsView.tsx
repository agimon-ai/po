import { useT } from '@agimon-ai/po-core/web';
import { EmptyState, LoadingState, SettingsNote, TooltipProvider } from '@agimon-ai/po-web-components';

import type { ReviewSettingsState, ReviewSettingsChange } from '../../../../types/reviewSettings';
import type { ReviewModelTierSummaries } from '../../_lib/modelTiers';
import type { ReviewModel } from './ReviewModelPicker';
import { ReviewSettingsCard } from './ReviewSettingsCard';

export interface ReviewsSettingsViewProps {
  renderStory?: (feature: ReviewSettingsState['features'][number]) => import('react').ReactNode;
  state?: ReviewSettingsState;
  catalog?: readonly ReviewModel[];
  tiers?: ReviewModelTierSummaries;
  error?: 'load' | 'conflict' | 'save' | 'unavailable';
  catalogError?: boolean;
  saving?: boolean;
  initiallyOpen?: string;
  onEditTiers?: () => void;
  onChange: (change: ReviewSettingsChange) => void;
  onReload: () => void;
}

export function ReviewsSettingsView({
  renderStory,
  state,
  catalog,
  tiers,
  error,
  catalogError,
  saving,
  initiallyOpen,
  onEditTiers,
  onChange,
  onReload,
}: ReviewsSettingsViewProps) {
  const t = useT();
  const retry = { label: t('reviews.reload', 'Reload'), onAction: onReload };
  if (error === 'load')
    return <EmptyState tone="error" title={t('reviews.load', 'Could not load reviews')} action={retry} />;
  if (error === 'unavailable')
    return (
      <EmptyState
        title={t('reviews.none', 'No reviews available')}
        description={t('reviews.plugins', 'Enable a plugin that provides reviews.')}
      />
    );
  if (!state) return <LoadingState label={t('reviews.loading', 'Loading reviews')} />;
  const workspace = state.scope === 'workspace';
  const features = state.features.filter(({ descriptor }) => !workspace || descriptor.supportsWorkspace);
  if (!features.length)
    return (
      <EmptyState
        title={t('reviews.none', 'No reviews available')}
        description={t('reviews.plugins', 'Enable a plugin that provides reviews.')}
      />
    );
  return (
    <TooltipProvider>
      <div className="flex min-w-0 flex-col gap-4" aria-busy={saving}>
        <div aria-live="polite" className="empty:hidden">
          {error && (
            <EmptyState
              size="compact"
              tone="error"
              title={
                error === 'conflict'
                  ? t('reviews.conflict', 'Reviews changed elsewhere. Reload before editing.')
                  : t('reviews.save', 'Could not save reviews')
              }
              action={retry}
            />
          )}
          {!state.writable && <SettingsNote>{t('reviews.readOnly', 'Reviews are read-only.')}</SettingsNote>}
          {catalogError ? (
            <EmptyState
              size="compact"
              tone="error"
              title={t('reviews.catalog', 'Could not load models')}
              action={retry}
            />
          ) : catalog?.length === 0 ? (
            <SettingsNote>{t('reviews.noModels', 'Connect a provider to choose models.')}</SettingsNote>
          ) : null}
          {saving && <SettingsNote>{t('reviews.saving', 'Saving reviews…')}</SettingsNote>}
        </div>
        {features.map((feature) =>
          feature.descriptor.id === 'story' ? (
            renderStory?.(feature)
          ) : (
            <ReviewSettingsCard
              key={feature.descriptor.id}
              feature={feature}
              workspace={workspace}
              disabled={!state.writable || !!saving || error === 'conflict'}
              catalog={catalog}
              tiers={tiers}
              initiallyOpen={feature.descriptor.id === initiallyOpen}
              onEditTiers={onEditTiers}
              onChange={onChange}
            />
          ),
        )}
      </div>
    </TooltipProvider>
  );
}
