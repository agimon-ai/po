import {
  MODEL_CHOICE_THINKING_LEVELS,
  MODEL_CHOICE_TIERS,
  parseModelChoice,
  useT,
  type ModelChoiceTier,
} from '@agimon-ai/po-core/web';
import { useId, type ReactNode } from 'react';

import { ChevronDownIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { Popover, PopoverContent, PopoverFooter, PopoverTrigger } from './Popover';
import { RadioGroup, RadioGroupItem } from './RadioGroup';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from './Select';

/** Live model and thinking summary for one background tier. */
export interface ModelChoiceTierSummary {
  readonly model?: string;
  readonly thinking?: string;
}

/** Live summaries for the three background tiers, keyed by tier name. */
export type ModelChoiceTiers = Partial<Record<ModelChoiceTier, ModelChoiceTierSummary>>;

/** One model entry in the Custom picker, optionally grouped by provider. */
export interface ModelChoiceModelOption {
  readonly value: string;
  readonly label: string;
  readonly group?: string;
}

/**
 * Payload emitted by `ModelChoice` on every edit.
 * - Picking a tier emits `{ model: tier, thinking: null }` so the tier's thinking applies.
 * - Picking or editing Custom emits `{ model: 'provider/id', thinking: level | null }`.
 */
export interface ModelChoiceChange {
  readonly model: string | null;
  readonly thinking: string | null;
}

export interface ModelChoiceProps {
  /** Saved value: a tier name (`fast` | `standard` | `strong`), a custom `provider/model-id`, or unset. */
  value?: string | null;
  /** Saved thinking level for a custom model choice, or unset. */
  thinking?: string | null;
  /** Live tier summaries shown on the trigger and in the radio list. */
  tiers: ModelChoiceTiers;
  /** Available models for the Custom picker. */
  models: readonly ModelChoiceModelOption[];
  /** Tier marked "Default" and selected when `value` is unset. Omit when unset inherits from another setting. */
  defaultTier?: ModelChoiceTier;
  /** Trigger text shown when `value` is unset and `defaultTier` is omitted (e.g. "Team's choice"). */
  inheritLabel?: string;
  /** Show the Thinking effort picker under Custom. Defaults to true. */
  hasThinking?: boolean;
  /** Whether the setting is overridden at this scope. */
  overridden?: boolean;
  /** Optional origin label; when `overridden` is omitted, any value other than `'default'` counts as overridden. */
  origin?: string;
  /** Accessible name for the trigger and radio group. */
  label?: string;
  /** Disables the trigger and prevents opening the popover. */
  disabled?: boolean;
  /** Called when the user selects a tier or edits the custom model or thinking level. */
  onChange: (next: ModelChoiceChange) => void;
  /** Clears both model and thinking back to unset. */
  onReset?: () => void;
  /** Opens the Model tiers settings page from the popover footer. */
  onEditTiers?: () => void;
  /** Controlled open state for the popover. */
  open?: boolean;
  /** Initial open state for uncontrolled usage and still stories. */
  defaultOpen?: boolean;
  /** Called when the popover open state changes. */
  onOpenChange?: (open: boolean) => void;
  /** Additional classes for the trigger button. */
  className?: string;
  /** Base `data-testid` for the trigger (defaults to `'model-choice'`). */
  testId?: string;
}

const CUSTOM_VALUE = 'custom';
const THINKING_DEFAULT_VALUE = '__default__';

/** Extracts the short model name from `provider/model-id`, or returns the string unchanged. */
function shortModelName(model: string): string {
  const slash = model.indexOf('/');
  return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

/** Resolves a model identifier to its option label when known, otherwise its short model name. */
function resolveModelLabel(model: string, models: readonly ModelChoiceModelOption[]): string {
  return models.find((option) => option.value === model || option.label === model)?.label ?? shortModelName(model);
}

/** Formats `model · thinking` (or just `model` when thinking is absent) for trigger and tier rows. */
function formatRunsOn(
  model: string | undefined,
  thinking: string | null | undefined,
  models: readonly ModelChoiceModelOption[],
): string | undefined {
  const trimmedModel = model?.trim();
  if (!trimmedModel) return undefined;
  const label = resolveModelLabel(trimmedModel, models);
  const trimmedThinking = thinking?.trim();
  return trimmedThinking ? `${label} · ${trimmedThinking}` : label;
}

interface ChoiceRowProps {
  id: string;
  value: string;
  title: ReactNode;
  meta?: string;
  detail: string;
  /** The row continues into fields below it, so its bottom corners square off. */
  joined?: boolean;
  testId?: string;
}

/** One choice in the popover: a radio row with its label on the left and what it runs on the right. */
function ChoiceRow({ id, value, title, meta, detail, joined = false, testId }: ChoiceRowProps) {
  return (
    <label
      htmlFor={id}
      data-testid={testId}
      className={cn(
        'flex w-full cursor-pointer items-start gap-3 rounded-md px-3 py-2 transition-colors hover:bg-po-deep has-[[data-state=checked]]:bg-po-tint-green',
        joined && 'rounded-b-none',
      )}
    >
      <RadioGroupItem id={id} value={value} className="mt-1" />
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex items-baseline justify-between gap-3">
          <span className="text-base text-po-hi">{title}</span>
          {meta === undefined ? null : <span className="truncate font-mono text-sm text-po-dim">{meta}</span>}
        </span>
        <span className="text-sm text-po-dim">{detail}</span>
      </span>
    </label>
  );
}

/**
 * Shared single-line Model choice control for plugin settings.
 * The trigger names the active tier or custom model in one line; the popover
 * lists Fast / Standard / Strong with live summaries and an inline Custom picker.
 */
export function ModelChoice({
  value,
  thinking,
  tiers,
  models,
  defaultTier,
  inheritLabel,
  hasThinking = true,
  overridden,
  origin,
  label,
  disabled = false,
  onChange,
  onReset,
  onEditTiers,
  open,
  defaultOpen,
  onOpenChange,
  className,
  testId = 'model-choice',
}: ModelChoiceProps) {
  const t = useT();
  const idPrefix = useId();
  const parsed = parseModelChoice(value);
  const isOverridden = overridden ?? (origin !== undefined && origin !== 'default');
  const accessibleLabel = label ?? t('webComponents.modelChoice.label', 'Model choice');

  const tierLabels: Record<ModelChoiceTier, { label: string; detail: string }> = {
    fast: {
      label: t('webComponents.modelChoice.tier.fast', 'Fast'),
      detail: t('webComponents.modelChoice.tier.fastDetail', 'Quick background work'),
    },
    standard: {
      label: t('webComponents.modelChoice.tier.standard', 'Standard'),
      detail: t('webComponents.modelChoice.tier.standardDetail', 'Balanced quality and cost'),
    },
    strong: {
      label: t('webComponents.modelChoice.tier.strong', 'Strong'),
      detail: t('webComponents.modelChoice.tier.strongDetail', 'Hardest judgement calls'),
    },
  };

  const isCustom = parsed?.kind === 'custom';
  const activeTier: ModelChoiceTier | undefined =
    parsed?.kind === 'tier' ? parsed.tier : isCustom ? undefined : defaultTier;
  const radioValue = isCustom ? CUSTOM_VALUE : (activeTier ?? '');
  const normalizedThinking = thinking?.trim() ? thinking.trim() : undefined;

  const triggerName = isCustom
    ? t('webComponents.modelChoice.custom', 'Custom')
    : activeTier !== undefined
      ? tierLabels[activeTier].label
      : (inheritLabel ?? t('webComponents.modelChoice.inherit', 'Default'));

  const triggerRunsOn = isCustom
    ? formatRunsOn(parsed.model, hasThinking ? normalizedThinking : undefined, models)
    : activeTier !== undefined
      ? formatRunsOn(tiers[activeTier]?.model, tiers[activeTier]?.thinking, models)
      : undefined;

  const triggerAriaLabel =
    triggerRunsOn === undefined
      ? `${accessibleLabel}: ${triggerName}`
      : `${accessibleLabel}: ${triggerName}, ${triggerRunsOn}`;

  const handleRadioChange = (next: string) => {
    if (next !== CUSTOM_VALUE) {
      onChange({ model: next, thinking: null });
      return;
    }
    if (isCustom) return;
    // Custom starts from what the row runs on now, so switching changes nothing until a pick.
    const from = (activeTier ? tiers[activeTier] : undefined) ?? tiers.fast ?? tiers.standard ?? tiers.strong;
    const matched =
      from?.model === undefined
        ? undefined
        : models.find((option) => option.value === from.model || option.label === from.model)?.value;
    const initialModel =
      matched ??
      (from?.model !== undefined && from.model.includes('/') ? from.model : undefined) ??
      models[0]?.value ??
      null;
    const initialThinking = hasThinking ? (from?.thinking ?? null) : null;
    onChange({ model: initialModel, thinking: initialThinking });
  };

  const groups = [...new Set(models.map((option) => option.group ?? ''))];

  return (
    <Popover open={open} defaultOpen={defaultOpen} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-slot="model-choice-trigger"
          data-testid={testId}
          data-overridden={isOverridden || undefined}
          aria-label={triggerAriaLabel}
          className={cn(
            'flex h-8 w-full cursor-pointer items-center gap-2 rounded border border-po-border bg-po-deep px-2.5 text-left text-base outline-none transition-colors hover:border-po-green/50 focus-visible:ring-2 focus-visible:ring-po-green/70 disabled:pointer-events-none disabled:opacity-40 sm:w-72',
            className,
          )}
        >
          <span className="shrink-0 text-po-hi">{triggerName}</span>
          {triggerRunsOn === undefined ? (
            <span className="min-w-0 flex-1" />
          ) : (
            <span className="min-w-0 flex-1 truncate text-right font-mono text-sm text-po-dim">{triggerRunsOn}</span>
          )}
          <ChevronDownIcon aria-hidden className="size-3 shrink-0 text-po-faint" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" data-testid={`${testId}-popover`} className="w-88">
        <RadioGroup
          aria-label={accessibleLabel}
          value={radioValue}
          disabled={disabled}
          onValueChange={handleRadioChange}
          className="gap-0.5 p-1.5"
        >
          {MODEL_CHOICE_TIERS.map((tierName) => {
            const summary = tiers[tierName];
            return (
              <ChoiceRow
                key={tierName}
                id={`${idPrefix}-${tierName}`}
                value={tierName}
                testId={`${testId}-tier-${tierName}`}
                title={
                  <>
                    {tierLabels[tierName].label}
                    {tierName === defaultTier ? (
                      <span className="ml-2 text-sm text-po-dim">
                        {t('webComponents.modelChoice.defaultTag', 'Default')}
                      </span>
                    ) : null}
                  </>
                }
                meta={formatRunsOn(summary?.model, summary?.thinking, models)}
                detail={tierLabels[tierName].detail}
              />
            );
          })}
          <div className="mx-3 my-1 h-px bg-po-border-soft" />
          <ChoiceRow
            id={`${idPrefix}-${CUSTOM_VALUE}`}
            value={CUSTOM_VALUE}
            testId={`${testId}-custom`}
            title={t('webComponents.modelChoice.custom', 'Custom')}
            detail={
              hasThinking
                ? t('webComponents.modelChoice.customDetail', 'Pick a model and thinking effort for this setting')
                : t('webComponents.modelChoice.customDetailNoThinking', 'Pick a model for this setting')
            }
            joined={isCustom}
          />
          {isCustom ? (
            <div
              data-testid={`${testId}-custom-fields`}
              className={cn(
                'grid gap-x-2 gap-y-1 rounded-b-md bg-po-tint-green px-3 pb-3 pl-[2.6rem]',
                hasThinking ? 'grid-cols-[1fr_7rem]' : 'grid-cols-1',
              )}
            >
              <span className="text-sm text-po-dim">{t('webComponents.modelChoice.model', 'Model')}</span>
              {hasThinking ? (
                <span className="text-sm text-po-dim">{t('webComponents.modelChoice.thinking', 'Thinking')}</span>
              ) : null}
              <Select
                value={parsed.model}
                disabled={disabled}
                onValueChange={(nextModel) =>
                  onChange({ model: nextModel, thinking: hasThinking ? (normalizedThinking ?? null) : null })
                }
              >
                <SelectTrigger
                  data-testid={`${testId}-model-select`}
                  aria-label={t('webComponents.modelChoice.modelAriaLabel', '{label}: model', {
                    label: accessibleLabel,
                  })}
                  className="h-8 w-full text-sm"
                >
                  <SelectValue>{resolveModelLabel(parsed.model, models)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {groups.map((group) => {
                    const items = models.filter((option) => (option.group ?? '') === group);
                    if (group === '') {
                      return items.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                          {option.label}
                        </SelectItem>
                      ));
                    }
                    return (
                      <SelectGroup key={group}>
                        <SelectLabel>{group}</SelectLabel>
                        {items.map((option) => (
                          <SelectItem key={option.value} value={option.value}>
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    );
                  })}
                </SelectContent>
              </Select>
              {hasThinking ? (
                <Select
                  value={normalizedThinking ?? THINKING_DEFAULT_VALUE}
                  disabled={disabled}
                  onValueChange={(nextThinking) =>
                    onChange({
                      model: parsed.model,
                      thinking: nextThinking === THINKING_DEFAULT_VALUE ? null : nextThinking,
                    })
                  }
                >
                  <SelectTrigger
                    data-testid={`${testId}-thinking-select`}
                    aria-label={t('webComponents.modelChoice.thinkingAriaLabel', '{label}: thinking effort', {
                      label: accessibleLabel,
                    })}
                    className="h-8 w-full text-sm"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={THINKING_DEFAULT_VALUE}>
                      {t('webComponents.modelChoice.thinkingDefault', 'Default')}
                    </SelectItem>
                    {MODEL_CHOICE_THINKING_LEVELS.map((level) => (
                      <SelectItem key={level} value={level}>
                        {level}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : null}
            </div>
          ) : null}
        </RadioGroup>

        <PopoverFooter>
          <span>
            {isCustom
              ? t('webComponents.modelChoice.footerPinned', 'Pinned. Tier changes do not apply.')
              : t('webComponents.modelChoice.footerFollowsTiers', 'Follows your tier settings.')}
          </span>
          {(isOverridden && onReset) || onEditTiers ? (
            <span className="flex shrink-0 items-center gap-3">
              {isOverridden && onReset ? (
                <button
                  type="button"
                  disabled={disabled}
                  data-testid={`${testId}-reset`}
                  onClick={onReset}
                  className="cursor-pointer text-po-dim underline-offset-4 hover:text-po-text hover:underline disabled:pointer-events-none disabled:opacity-40"
                >
                  {t('webComponents.modelChoice.reset', 'Reset')}
                </button>
              ) : null}
              {onEditTiers ? (
                <button
                  type="button"
                  data-testid={`${testId}-edit-tiers`}
                  onClick={onEditTiers}
                  className="cursor-pointer text-po-dim underline-offset-4 hover:text-po-text hover:underline"
                >
                  {t('webComponents.modelChoice.editTiers', 'Edit tiers')}
                </button>
              ) : null}
            </span>
          ) : null}
        </PopoverFooter>
      </PopoverContent>
    </Popover>
  );
}
