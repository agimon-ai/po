import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  CloseIcon,
  ImageIcon,
  ProviderLogo,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  ShieldIcon,
  SparklesIcon,
  Switch,
  TargetIcon,
  TerminalIcon,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@agimon-ai/po-web-components';

import type { ReviewSettingsFeature, ReviewSettingsChange } from '../../../../types/reviewSettings';
import {
  findCatalogModel,
  formatReviewTierSummary,
  parseReviewTier,
  reviewTierLabel,
  stripThinkingSuffix,
  type ReviewModelTierSummaries,
} from '../../_lib/modelTiers';
import { ReviewModelPicker, type ReviewModel } from './ReviewModelPicker';

interface Props {
  feature: ReviewSettingsFeature;
  workspace: boolean;
  disabled: boolean;
  catalog?: readonly ReviewModel[];
  tiers?: ReviewModelTierSummaries;
  initiallyOpen?: boolean;
  onEditTiers?: () => void;
  onChange: (change: ReviewSettingsChange) => void;
}

export function ReviewCardHeader({
  icon,
  title,
  description,
  children,
}: {
  icon: ReviewSettingsFeature['descriptor']['icon'];
  title: string;
  description: import('react').ReactNode;
  children: import('react').ReactNode;
}) {
  const Icon = { target: TargetIcon, code: TerminalIcon, shield: ShieldIcon, image: ImageIcon }[icon];
  return (
    <SettingsRow className="flex-nowrap gap-x-3">
      <Icon aria-hidden className="size-5 shrink-0 text-po-dim" />
      <SettingsRowText>
        <SettingsRowTitle>{title}</SettingsRowTitle>
        {description}
      </SettingsRowText>
      {children}
    </SettingsRow>
  );
}

export function ReviewSettingsCard({
  feature,
  workspace,
  disabled,
  catalog,
  tiers,
  initiallyOpen,
  onEditTiers,
  onChange,
}: Props) {
  const t = useT();
  const {
    descriptor,
    effective: { enabled, models, origins },
  } = feature;
  const { id, selection, maxModels } = descriptor;
  const multiple = selection === 'multiple';
  const locked = disabled || !enabled;
  const hasTiers = Object.values(tiers ?? {}).some((entry) => Boolean(entry?.model ?? entry?.models?.[0]));
  const label = descriptor.labelKey ? t(descriptor.labelKey, descriptor.label) : descriptor.label;
  const inherited = t('reviews.inherited', 'Inherited from this computer');
  const overridden = origins.enabled === 'workspace' || origins.models === 'workspace';
  return (
    <SettingsCard>
      <ReviewCardHeader
        icon={descriptor.icon}
        title={label}
        description={
          <>
            <SettingsRowDescription>
              {descriptor.descriptionKey
                ? t(descriptor.descriptionKey, descriptor.description)
                : descriptor.description}
            </SettingsRowDescription>
            {workspace && origins.enabled !== 'workspace' && <SettingsNote>{inherited}</SettingsNote>}
          </>
        }
      >
        <label className="flex min-h-11 min-w-11 items-center justify-end">
          <Switch
            aria-label={label}
            checked={enabled}
            disabled={disabled}
            onCheckedChange={(next) => onChange({ id, enabled: next })}
          />
        </label>
      </ReviewCardHeader>
      <div className={enabled ? '' : 'opacity-70'}>
        <SettingsRow className="flex-col items-start sm:flex-row sm:items-center">
          <SettingsRowText>
            <SettingsRowTitle>
              {multiple ? t('reviews.reviewers', 'Reviewers') : t('reviews.reviewer', 'Reviewer')}
            </SettingsRowTitle>
            {multiple && !models.length && (
              <SettingsRowDescription>{t('reviews.automatic', 'Automatic')}</SettingsRowDescription>
            )}
            {workspace && overridden && origins.models !== 'workspace' && <SettingsNote>{inherited}</SettingsNote>}
          </SettingsRowText>
          <ReviewModelPicker
            catalog={catalog ?? []}
            tiers={tiers}
            values={models}
            multiple={multiple}
            initiallyOpen={initiallyOpen}
            label={label}
            onEditTiers={onEditTiers}
            disabled={locked || (!catalog?.length && !hasTiers) || (multiple && models.length >= maxModels)}
            onChange={(next) => onChange({ id, models: next })}
          />
        </SettingsRow>
        {models.map((value) => {
          const tier = parseReviewTier(value);
          const model = tier ? undefined : findCatalogModel(catalog, value);
          if (!multiple && (tier || model)) return null;
          const name = tier ? reviewTierLabel(tier, t) : (model?.name ?? value);
          const provider = model?.provider ?? stripThinkingSuffix(value).split('/')[0];
          const description = tier
            ? (formatReviewTierSummary(tier, tiers, catalog) ??
              t('reviews.tier.followsSettings', 'Follows your tier settings'))
            : (model?.providerName ?? provider);
          const remove = t('reviews.remove', 'Remove {model}', { model: name });
          return (
            <SettingsRow key={value} className="flex-nowrap gap-x-3 py-1">
              {tier ? (
                <span
                  aria-hidden
                  className="flex size-10 shrink-0 items-center justify-center rounded-lg border border-po-border-soft bg-po-deep text-po-hi"
                >
                  <SparklesIcon className="size-5" />
                </span>
              ) : (
                <ProviderLogo id={provider} name={model?.providerName ?? provider} />
              )}
              <SettingsRowText className="wrap-anywhere">
                <SettingsRowTitle className="font-semibold">{name}</SettingsRowTitle>
                <SettingsRowDescription>{description}</SettingsRowDescription>
                {!tier && catalog && !model && (
                  <Badge className="self-start" tone="yellow">
                    {t('reviews.unavailable', 'Unavailable')}
                  </Badge>
                )}
              </SettingsRowText>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    className="size-11"
                    variant="ghost"
                    disabled={locked}
                    aria-label={remove}
                    onClick={() => onChange({ id, models: models.filter((entry) => entry !== value) })}
                  >
                    <CloseIcon aria-hidden />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{remove}</TooltipContent>
              </Tooltip>
            </SettingsRow>
          );
        })}
        {descriptor.modelsHelpText && (
          <SettingsNote className="px-5 pb-4 pt-2">
            {descriptor.modelsHelpTextKey
              ? t(descriptor.modelsHelpTextKey, descriptor.modelsHelpText)
              : descriptor.modelsHelpText}
          </SettingsNote>
        )}
      </div>
      {workspace && overridden && (
        <SettingsRow>
          <Button variant="ghost" disabled={disabled} onClick={() => onChange({ id, enabled: null, models: null })}>
            {t('reviews.reset', 'Reset to inherited')}
          </Button>
        </SettingsRow>
      )}
    </SettingsCard>
  );
}
