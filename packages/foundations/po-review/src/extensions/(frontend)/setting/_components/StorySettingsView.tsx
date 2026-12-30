import {
  Badge,
  Button,
  ModelChoice,
  SettingsNote,
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  Switch,
} from '@agimon-ai/po-web-components';

import { formatReviewTierSummary, parseReviewTier, reviewTierLabel } from '../../_lib/modelTiers';
import { ReviewCardHeader } from './ReviewSettingsCard';
import { type StoryControls } from './storySettings';

function readOnlyReviewer(d: StoryControls, t: NonNullable<StoryControls['translate']>): string {
  if (!d.reviewer) return t('reviews.automatic', 'Automatic');
  const tier = parseReviewTier(d.reviewer);
  if (tier) {
    const label = reviewTierLabel(tier, t);
    const catalog = d.models.map((m) => ({ id: m.value, name: m.label }));
    const summary = formatReviewTierSummary(tier, d.tiers, catalog);
    return summary ? `${label} · ${summary}` : label;
  }
  return d.models.find((m) => m.value === d.reviewer)?.label ?? d.reviewer;
}

export function StorySettingsView({ d }: { d: StoryControls }) {
  const t = d.translate ?? ((_key: string, copy: string) => copy);
  const timing = [t('reviews.story.automatic', 'Once per changed component'), t('reviews.story.demand', 'On demand')];
  return (
    <SettingsCard>
      {d.gate ? (
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>{d.gate[0]}</SettingsRowTitle>
            <SettingsRowDescription>{d.gate[1]}</SettingsRowDescription>
          </SettingsRowText>
          {d.gate.slice(2).map((label) => (
            <Button key={label} onClick={() => d.proceed(label)}>
              {label}
            </Button>
          ))}
        </SettingsRow>
      ) : (
        <>
          <ReviewCardHeader
            icon="image"
            title={t('reviews.story.title', 'Story review')}
            description={
              <>
                <SettingsRowDescription>
                  {t('reviews.story.description', 'Check rendered stories against your design guidelines.')}
                </SettingsRowDescription>
                {d.readOnly && <SettingsNote>{d.scope}</SettingsNote>}
              </>
            }
          >
            {d.readOnly ? (
              <Badge tone={d.enabled ? 'green' : 'neutral'}>{d.status ?? 'On · Host'}</Badge>
            ) : (
              <label className="flex min-h-11 min-w-11 items-center justify-end">
                <Switch
                  aria-label={t('reviews.story.title', 'Story review')}
                  checked={d.enabled}
                  disabled={d.busy}
                  onCheckedChange={d.setEnabled}
                />
              </label>
            )}
          </ReviewCardHeader>
          {!d.enabled && d.saved && !d.readOnly && !d.offline && !d.missing ? (
            <div className="opacity-70">
              <SettingsRow className="flex-col items-start sm:flex-row sm:items-center">
                <SettingsRowText>
                  <SettingsRowTitle>{t('reviews.reviewer', 'Reviewer')}</SettingsRowTitle>
                </SettingsRowText>
                <ModelChoice
                  value={d.reviewer}
                  tiers={d.tiers}
                  models={d.models}
                  hasThinking={false}
                  inheritLabel={t('reviews.automatic', 'Automatic')}
                  overridden={d.reviewer !== null}
                  label={t('reviews.reviewer', 'Reviewer')}
                  className="sm:w-96"
                  disabled
                  onChange={() => {}}
                />
              </SettingsRow>
              <SettingsNote className="px-5 pb-4 pt-2">
                {d.message ?? 'Off. No story frames leave this computer for review.'}
              </SettingsNote>
              {!d.inherited && (
                <SettingsRow>
                  <Button variant="ghost" disabled={d.busy} onClick={d.reset}>
                    {t('reviews.story.reset', 'Reset to inherited')}
                  </Button>
                </SettingsRow>
              )}
            </div>
          ) : (
            <>
              <SettingsRow className="flex-col items-start sm:flex-row sm:items-center">
                <SettingsRowText>
                  <SettingsRowTitle>{t('reviews.story.timing', 'Review timing')}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {!d.readOnly && (d.timingInherited ?? d.inherited)
                      ? 'Inherited from defaults'
                      : d.readOnly
                        ? (d.timingHint ?? 'Inherited from this computer')
                        : d.trigger
                          ? 'Only when the assistant requests a review'
                          : 'When a changed component has a fresh story image'}
                  </SettingsRowDescription>
                </SettingsRowText>
                {d.readOnly ? (
                  timing[d.trigger]
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {timing.map((label, i) => (
                      <Button
                        key={label}
                        disabled={d.busy}
                        aria-pressed={i === d.trigger}
                        variant={i === d.trigger ? 'outline' : 'ghost'}
                        className="min-h-11"
                        onClick={() => d.setTrigger(i)}
                      >
                        {label}
                      </Button>
                    ))}
                  </div>
                )}
              </SettingsRow>
              <SettingsRow className="flex-col items-start sm:flex-row sm:items-center">
                <SettingsRowText>
                  <SettingsRowTitle>{t('reviews.reviewer', 'Reviewer')}</SettingsRowTitle>
                  {d.readOnly && <SettingsRowDescription>{readOnlyReviewer(d, t)}</SettingsRowDescription>}
                </SettingsRowText>
                {!d.readOnly && (
                  <ModelChoice
                    value={d.reviewer}
                    tiers={d.tiers}
                    models={d.models}
                    hasThinking={false}
                    inheritLabel={t('reviews.automatic', 'Automatic')}
                    overridden={d.reviewer !== null}
                    label={t('reviews.reviewer', 'Reviewer')}
                    className="sm:w-96"
                    disabled={d.busy || d.missing}
                    defaultOpen={d.initiallyOpen}
                    onReset={() => d.setReviewer(null)}
                    onEditTiers={d.onEditTiers}
                    onChange={({ model }) => d.setReviewer(model)}
                  />
                )}
              </SettingsRow>
              <div role="status" className="flex flex-col gap-2 px-5 py-4 text-po-dim">
                {d.message && <SettingsNote>{d.message}</SettingsNote>}
                {d.disclosure && <p>{d.disclosure}</p>}
                {!d.enabled && !d.message && <p>Saving turns off review for every workspace on this computer.</p>}
                {d.readOnly && <p>Change Story review in this computer’s settings.</p>}
              </div>
              {!d.readOnly && (!d.saved || !d.inherited) && (
                <SettingsRow className="justify-between">
                  <Button variant="ghost" disabled={d.busy || (d.inherited && !d.enabled)} onClick={d.reset}>
                    {t('reviews.story.reset', 'Reset to inherited')}
                  </Button>
                  {d.saved ? null : d.previewError || (d.enabled && d.missing) ? (
                    <Button variant="primary" disabled={d.busy} onClick={() => d.proceed('Retry')}>
                      {t('reviews.story.check', 'Check again')}
                    </Button>
                  ) : (
                    <Button variant="primary" disabled={d.busy || d.blocked} onClick={d.save}>
                      {d.action}
                    </Button>
                  )}
                </SettingsRow>
              )}
            </>
          )}
        </>
      )}
    </SettingsCard>
  );
}
