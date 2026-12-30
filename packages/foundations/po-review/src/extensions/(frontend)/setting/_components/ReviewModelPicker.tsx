import { MODEL_CHOICE_TIERS } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ModelChoice,
  PickerContent,
  type PickerItem,
  PlusIcon,
  Popover,
  PopoverTrigger,
  ProviderLogo,
} from '@agimon-ai/po-web-components';
import { useMemo, useState } from 'react';

import {
  formatReviewTierSummary,
  reviewTierLabel,
  toModelChoiceOptions,
  type ReviewModelTierSummaries,
} from '../../_lib/modelTiers';

export interface ReviewModel {
  id: string;
  name: string;
  provider: string;
  providerName: string;
}

interface Props {
  catalog: readonly ReviewModel[];
  tiers?: ReviewModelTierSummaries;
  values: readonly string[];
  multiple: boolean;
  disabled: boolean;
  initiallyOpen?: boolean;
  label?: string;
  onEditTiers?: () => void;
  onChange: (values: readonly string[]) => void;
}

export function ReviewModelPicker({
  catalog,
  tiers,
  values,
  multiple,
  disabled,
  initiallyOpen,
  label,
  onEditTiers,
  onChange,
}: Props) {
  const t = useT();
  const [open, setOpen] = useState(initiallyOpen ?? false);
  const automatic = t('reviews.automatic', 'Automatic');
  const modelOptions = useMemo(() => toModelChoiceOptions(catalog), [catalog]);

  if (!multiple) {
    const selected = values[0] ?? null;
    return (
      <ModelChoice
        value={selected}
        tiers={tiers ?? {}}
        models={modelOptions}
        hasThinking={false}
        inheritLabel={automatic}
        overridden={selected !== null}
        label={label ?? t('reviews.reviewer', 'Reviewer')}
        className="sm:w-96"
        disabled={disabled}
        defaultOpen={initiallyOpen}
        onReset={() => onChange([])}
        onEditTiers={onEditTiers}
        onChange={({ model }) => onChange(model ? [model] : [])}
      />
    );
  }

  const tierGroup = t('reviews.tiersGroup', 'Model tiers');
  const notConfigured = t('reviews.tier.notConfigured', 'Not configured');
  const tierItems: PickerItem[] = MODEL_CHOICE_TIERS.map((tier) => ({
    value: tier,
    title: reviewTierLabel(tier, t),
    group: tierGroup,
    subtitle: formatReviewTierSummary(tier, tiers, catalog) ?? notConfigured,
  }));
  const modelItems: PickerItem[] = [...catalog]
    .sort((a, b) => a.providerName.localeCompare(b.providerName))
    .map((model) => ({
      value: model.id,
      title: model.name,
      group: model.providerName,
      subtitle: model.id,
      lead: <ProviderLogo id={model.provider} name={model.providerName} />,
    }));
  const items: PickerItem[] = [...tierItems, ...modelItems];

  return (
    <Popover open={open && !disabled} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" disabled={disabled} className="h-auto min-h-11 max-w-full whitespace-normal py-2">
          <PlusIcon aria-hidden />
          {t('reviews.add', 'Add model')}
        </Button>
      </PopoverTrigger>
      <PickerContent
        title={t('reviews.choose', 'Choose a model')}
        side="bottom"
        align="end"
        collisionPadding={12}
        className="max-h-(--radix-popover-content-available-height)"
        filterable
        filterPlaceholder={t('reviews.search', 'Search models')}
        items={items}
        value={values}
        onSelect={(id) => {
          setOpen(false);
          if (values.includes(id)) return;
          if (id) onChange([...values, id]);
        }}
      />
    </Popover>
  );
}
