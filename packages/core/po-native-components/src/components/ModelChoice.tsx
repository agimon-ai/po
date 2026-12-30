import { useT } from '@agimon-ai/po-core/native';
import {
  MODEL_CHOICE_THINKING_LEVELS,
  MODEL_CHOICE_TIERS,
  parseModelChoice,
  type ModelChoiceTier,
} from '@agimon-ai/po-core/web';
import { useMemo } from 'react';
import { Pressable, type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { ChevronDownIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';
import { useControllable } from '../lib/useControllable';
import { Button } from './Button';
import { ListRow } from './List';
import { Select, type SelectOption } from './Select';
import { Sheet, SheetBody, SheetContent, SheetFooter, SheetHeader, SheetTitle } from './Sheet';

const MIN_ROW_HEIGHT = 44;
const DISABLED_OPACITY = 0.4;
const SEARCH_THRESHOLD = 6;

export interface ModelChoiceTierEntry {
  /** Ordered model ids (`provider/model-id`) in this tier; the first is the live lead model. */
  models: readonly string[];
  /** Optional thinking effort configured for this tier. */
  thinking?: string;
}

export type ModelChoiceTiers = Partial<Record<ModelChoiceTier, ModelChoiceTierEntry>>;

export interface ModelChoiceModel {
  /** `provider/model-id`, stored in config when Custom is chosen. */
  value: string;
  /** Human-readable model name (e.g. `claude-sonnet-5`). */
  label: string;
  /** Provider group heading (e.g. `Vertex Anthropic`). */
  group?: string;
}

export interface ModelChoiceValue {
  /** Tier name (`fast` | `standard` | `strong`) or custom `provider/model-id`. */
  model: string;
  /** Thinking level for custom, or `null` to clear thinking (always `null` for a tier). */
  thinking: string | null;
}

export interface ModelChoiceProps {
  /** Accessible name and sheet heading (e.g. "Summarization model"). */
  label?: string;
  /** Saved model setting: a tier name, a custom `provider/model-id`, or unset. */
  value?: string | null;
  /** Saved thinking level when Custom is chosen, or unset for the model's default. */
  thinking?: string | null;
  /** Live tier configuration from the host. */
  tiers?: ModelChoiceTiers;
  /** Available models for the Custom Model picker. */
  models: readonly ModelChoiceModel[];
  /** Tier used when `value` is unset; marks that tier with the "Default" tag. */
  defaultTier?: ModelChoiceTier;
  /** Trigger text when `value` is unset and no `defaultTier` applies. */
  inheritLabel?: string;
  /** Show the Thinking picker under Custom. Defaults to `true`. */
  hasThinking?: boolean;
  /** True when the setting has a saved override and can be reset. */
  overridden?: boolean;
  /** Clears both model and thinking back to unset. */
  onReset?: () => void;
  /** Disables opening the sheet or changing the choice. */
  disabled?: boolean;
  /** Called with `{ model: tier, thinking: null }` for a tier, or `{ model, thinking }` for custom. */
  onChange: (next: ModelChoiceValue) => void;
  /** Opens the Model tiers settings screen. Shown as "Edit tiers" in the sheet footer when provided. */
  onEditTiers?: () => void;
  /** Start with the sheet open, for deterministic stories. */
  defaultOpen?: boolean;
  /** Controlled open state. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  testID?: string;
  style?: StyleProp<ViewStyle>;
}

type Translate = ReturnType<typeof useT>;

function shortModelName(modelId: string, models: readonly ModelChoiceModel[]): string {
  const known = models.find((entry) => entry.value === modelId);
  if (known) return known.label;
  const slash = modelId.indexOf('/');
  return slash >= 0 && slash < modelId.length - 1 ? modelId.slice(slash + 1) : modelId;
}

function formatRunsOn(modelName: string | undefined, thinking: string | null | undefined): string | undefined {
  if (!modelName) return undefined;
  const effort = thinking?.trim();
  return effort ? `${modelName} · ${effort}` : modelName;
}

function tierLabel(tier: ModelChoiceTier, t: Translate): string {
  switch (tier) {
    case 'fast':
      return t('nativeComponents.modelChoice.tier.fast', 'Fast');
    case 'standard':
      return t('nativeComponents.modelChoice.tier.standard', 'Standard');
    case 'strong':
      return t('nativeComponents.modelChoice.tier.strong', 'Strong');
  }
}

function tierDetail(tier: ModelChoiceTier, t: Translate): string {
  switch (tier) {
    case 'fast':
      return t('nativeComponents.modelChoice.tier.fastDetail', 'Quick background work');
    case 'standard':
      return t('nativeComponents.modelChoice.tier.standardDetail', 'Balanced quality and cost');
    case 'strong':
      return t('nativeComponents.modelChoice.tier.strongDetail', 'Hardest judgement calls');
  }
}

function RadioIndicator({ checked }: { checked: boolean }) {
  return (
    <View style={[styles.radioOuter, checked && styles.radioOuterChecked]}>
      {checked ? <View style={styles.radioInner} /> : null}
    </View>
  );
}

/**
 * Shared Model choice control for native settings: a compact single-line trigger that opens a bottom
 * sheet with Fast / Standard / Strong tier rows and an inline Custom model and thinking picker.
 */
export function ModelChoice({
  label,
  value,
  thinking,
  tiers,
  models,
  defaultTier,
  inheritLabel,
  hasThinking = true,
  overridden = false,
  onReset,
  disabled = false,
  onChange,
  onEditTiers,
  defaultOpen = false,
  open: openProp,
  onOpenChange,
  testID,
  style,
}: ModelChoiceProps) {
  const t = useT();
  const [open, setOpen] = useControllable(openProp, defaultOpen, onOpenChange);

  const sheetTitle = label ?? t('nativeComponents.modelChoice.title', 'Model choice');
  const normalizedThinking = thinking?.trim() ? thinking.trim() : null;
  const parsed = parseModelChoice(value);

  const activeKind: 'tier' | 'custom' | 'inherit' =
    parsed?.kind === 'custom' ? 'custom' : parsed?.kind === 'tier' || defaultTier !== undefined ? 'tier' : 'inherit';
  const activeTier: ModelChoiceTier | undefined =
    parsed?.kind === 'tier' ? parsed.tier : activeKind === 'tier' ? defaultTier : undefined;
  const customModel = parsed?.kind === 'custom' ? parsed.model : undefined;

  const tierSummary = (tier: ModelChoiceTier): string | undefined => {
    const entry = tiers?.[tier];
    const lead = entry?.models?.[0];
    if (lead) return formatRunsOn(shortModelName(lead, models), entry.thinking);
    return tiers !== undefined ? t('nativeComponents.modelChoice.notConfigured', 'Not configured') : undefined;
  };

  const triggerName =
    activeKind === 'custom'
      ? t('nativeComponents.modelChoice.custom', 'Custom')
      : activeKind === 'tier' && activeTier !== undefined
        ? tierLabel(activeTier, t)
        : (inheritLabel ?? t('nativeComponents.modelChoice.default', 'Default'));

  const triggerMeta =
    activeKind === 'custom' && customModel
      ? formatRunsOn(shortModelName(customModel, models), hasThinking ? normalizedThinking : null)
      : activeKind === 'tier' && activeTier !== undefined
        ? tierSummary(activeTier)
        : undefined;

  const modelOptions = useMemo<SelectOption[]>(() => {
    const list: SelectOption[] = models.map((entry) => ({
      value: entry.value,
      label: entry.label,
      ...(entry.group !== undefined ? { group: entry.group } : {}),
    }));
    if (customModel && !list.some((entry) => entry.value === customModel)) {
      list.unshift({ value: customModel, label: shortModelName(customModel, models) });
    }
    return list;
  }, [models, customModel]);

  const thinkingOptions = useMemo<SelectOption[]>(
    () => MODEL_CHOICE_THINKING_LEVELS.map((level) => ({ value: level, label: level })),
    [],
  );

  const pickTier = (tier: ModelChoiceTier) => {
    selectionTick();
    if (parsed?.kind !== 'tier' || parsed.tier !== tier) {
      if (!(parsed === undefined && tier === defaultTier)) {
        onChange({ model: tier, thinking: null });
      }
    }
    setOpen(false);
  };

  const pickCustom = () => {
    selectionTick();
    if (activeKind === 'custom') return;
    const seedTier =
      activeTier ?? defaultTier ?? MODEL_CHOICE_TIERS.find((tier) => (tiers?.[tier]?.models?.length ?? 0) > 0);
    const seedEntry = seedTier ? tiers?.[seedTier] : undefined;
    const seedModel = seedEntry?.models?.[0] ?? models[0]?.value;
    if (!seedModel) return;
    const seedThinking = hasThinking ? seedEntry?.thinking?.trim() || null : null;
    onChange({ model: seedModel, thinking: seedThinking });
  };

  const footerText =
    activeKind === 'custom'
      ? t('nativeComponents.modelChoice.footerCustom', 'Pinned. Tier changes do not apply.')
      : t('nativeComponents.modelChoice.footerTier', 'Follows your tier settings.');

  const accessibilityValueText = triggerMeta ? `${triggerName}, ${triggerMeta}` : triggerName;

  return (
    <>
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={sheetTitle}
        accessibilityValue={{ text: accessibilityValueText }}
        accessibilityState={{ disabled, expanded: open }}
        disabled={disabled}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed, disabled && styles.disabled, style]}
      >
        <Text numberOfLines={1} style={styles.triggerName}>
          {triggerName}
        </Text>
        {triggerMeta === undefined ? null : (
          <Text numberOfLines={1} ellipsizeMode="tail" style={styles.triggerMeta}>
            {triggerMeta}
          </Text>
        )}
        <ChevronDownIcon size={14} color="faint" />
      </Pressable>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{sheetTitle}</SheetTitle>
            {overridden && onReset !== undefined ? (
              <Button
                variant="ghost"
                size="xs"
                onPress={() => {
                  setOpen(false);
                  onReset();
                }}
              >
                {t('nativeComponents.modelChoice.reset', 'Reset')}
              </Button>
            ) : null}
          </SheetHeader>

          <SheetBody style={styles.body}>
            <View accessibilityRole="radiogroup" accessibilityLabel={sheetTitle} style={styles.group}>
              {MODEL_CHOICE_TIERS.map((tier) => {
                const selected = activeKind === 'tier' && activeTier === tier;
                const name = tierLabel(tier, t);
                const meta = tierSummary(tier);
                const isDefault = tier === defaultTier;
                return (
                  <ListRow
                    key={tier}
                    leading={<RadioIndicator checked={selected} />}
                    title={
                      <View style={styles.rowHeader}>
                        <View style={styles.rowTitleGroup}>
                          <Text style={[styles.rowTitle, selected && styles.rowTitleSelected]}>{name}</Text>
                          {isDefault ? (
                            <Text style={styles.defaultTag}>
                              {t('nativeComponents.modelChoice.default', 'Default')}
                            </Text>
                          ) : null}
                        </View>
                        {meta === undefined ? null : (
                          <Text numberOfLines={1} ellipsizeMode="tail" style={styles.rowMeta}>
                            {meta}
                          </Text>
                        )}
                      </View>
                    }
                    description={<Text style={styles.rowDetail}>{tierDetail(tier, t)}</Text>}
                    selected={selected}
                    disclosure={false}
                    accessibilityLabel={meta ? `${name}, ${meta}` : name}
                    onPress={() => pickTier(tier)}
                    style={styles.choiceRow}
                  />
                );
              })}

              <View style={styles.divider} />

              <View style={styles.customBlock}>
                <ListRow
                  leading={<RadioIndicator checked={activeKind === 'custom'} />}
                  title={
                    <Text style={[styles.rowTitle, activeKind === 'custom' && styles.rowTitleSelected]}>
                      {t('nativeComponents.modelChoice.custom', 'Custom')}
                    </Text>
                  }
                  description={
                    <Text style={styles.rowDetail}>
                      {hasThinking
                        ? t(
                            'nativeComponents.modelChoice.customDetail',
                            'Pick a model and thinking effort for this setting',
                          )
                        : t('nativeComponents.modelChoice.customDetailNoThinking', 'Pick a model for this setting')}
                    </Text>
                  }
                  selected={activeKind === 'custom'}
                  disclosure={false}
                  accessibilityLabel={t('nativeComponents.modelChoice.custom', 'Custom')}
                  onPress={pickCustom}
                  style={[styles.choiceRow, activeKind === 'custom' && styles.choiceRowJoined]}
                />

                {activeKind === 'custom' && customModel ? (
                  <View style={styles.customPickers}>
                    <View style={styles.modelField}>
                      <Text style={styles.fieldLabel}>{t('nativeComponents.modelChoice.model', 'Model')}</Text>
                      <Select
                        title={t('nativeComponents.modelChoice.model', 'Model')}
                        options={modelOptions}
                        value={customModel}
                        onValueChange={(nextModel) =>
                          onChange({ model: nextModel, thinking: hasThinking ? normalizedThinking : null })
                        }
                        {...(modelOptions.length > SEARCH_THRESHOLD
                          ? { searchPlaceholder: t('nativeComponents.modelChoice.searchModels', 'Search models') }
                          : {})}
                        style={styles.pickerTrigger}
                      />
                    </View>

                    {hasThinking ? (
                      <View style={styles.thinkingField}>
                        <Text style={styles.fieldLabel}>{t('nativeComponents.modelChoice.thinking', 'Thinking')}</Text>
                        <Select
                          title={t('nativeComponents.modelChoice.thinking', 'Thinking')}
                          options={thinkingOptions}
                          value={normalizedThinking ?? undefined}
                          placeholder={t('nativeComponents.modelChoice.modelDefault', 'Default')}
                          clearLabel={t('nativeComponents.modelChoice.modelDefault', 'Default')}
                          onClear={() => onChange({ model: customModel, thinking: null })}
                          onValueChange={(nextThinking) => onChange({ model: customModel, thinking: nextThinking })}
                          style={styles.pickerTrigger}
                        />
                      </View>
                    ) : null}
                  </View>
                ) : null}
              </View>
            </View>
          </SheetBody>
          <SheetFooter style={styles.footer}>
            <Text style={styles.footerCopy}>{footerText}</Text>
            {onEditTiers === undefined ? null : (
              <Button
                variant="ghost"
                size="xs"
                onPress={() => {
                  setOpen(false);
                  onEditTiers();
                }}
              >
                {t('nativeComponents.modelChoice.editTiers', 'Edit tiers')}
              </Button>
            )}
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = (size: 'xs' | 'sm' | 'base') => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
  });
  return {
    trigger: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
      minHeight: MIN_ROW_HEIGHT,
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.deep,
    },
    pressed: { opacity: 0.7 },
    disabled: { opacity: DISABLED_OPACITY },
    triggerName: {
      ...sans('base'),
      color: theme.colors.hi,
      fontWeight: theme.fontWeight.medium,
      flexShrink: 0,
    },
    triggerMeta: {
      flex: 1,
      minWidth: 0,
      textAlign: 'right',
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.dim,
    },
    body: {
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
    },
    group: {
      gap: theme.spacing(0.5),
    },
    choiceRow: {
      alignItems: 'flex-start',
      borderRadius: theme.borderRadius.md,
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2.5),
    },
    choiceRowJoined: {
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
    },
    radioOuter: {
      width: 18,
      height: 18,
      marginTop: 2,
      borderRadius: theme.borderRadius.full,
      borderWidth: 1.5,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.deep,
      alignItems: 'center',
      justifyContent: 'center',
    },
    radioOuterChecked: {
      borderColor: theme.colors.green,
      backgroundColor: theme.colors.panel,
    },
    radioInner: {
      width: 8,
      height: 8,
      borderRadius: theme.borderRadius.full,
      backgroundColor: theme.colors.green,
    },
    rowHeader: {
      flexDirection: 'row',
      alignItems: 'baseline',
      justifyContent: 'space-between',
      gap: theme.spacing(2),
    },
    rowTitleGroup: {
      flexDirection: 'row',
      alignItems: 'baseline',
      gap: theme.spacing(2),
      flexShrink: 0,
    },
    rowTitle: {
      ...sans('base'),
      color: theme.colors.hi,
      fontWeight: theme.fontWeight.medium,
    },
    rowTitleSelected: {
      color: theme.colors.hi,
      fontWeight: theme.fontWeight.semibold,
    },
    defaultTag: {
      ...sans('xs'),
      color: theme.colors.dim,
    },
    rowMeta: {
      flex: 1,
      minWidth: 0,
      textAlign: 'right',
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.xs,
      lineHeight: theme.lineHeight.xs,
      color: theme.colors.dim,
    },
    rowDetail: {
      ...sans('sm'),
      color: theme.colors.dim,
      lineHeight: theme.lineHeightRelaxed.sm,
    },
    divider: {
      height: StyleSheet.hairlineWidth,
      marginHorizontal: theme.spacing(3),
      marginVertical: theme.spacing(1.5),
      backgroundColor: theme.colors['border-soft'],
    },
    customBlock: {
      borderRadius: theme.borderRadius.md,
      overflow: 'hidden',
    },
    customPickers: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: theme.spacing(2),
      backgroundColor: theme.colors['tint-green'],
      paddingLeft: theme.spacing(10.5),
      paddingRight: theme.spacing(3),
      paddingTop: theme.spacing(1),
      paddingBottom: theme.spacing(3),
      borderBottomLeftRadius: theme.borderRadius.md,
      borderBottomRightRadius: theme.borderRadius.md,
    },
    modelField: {
      flex: 1,
      minWidth: 150,
      gap: theme.spacing(1),
    },
    thinkingField: {
      minWidth: 112,
      gap: theme.spacing(1),
    },
    fieldLabel: {
      ...sans('xs'),
      color: theme.colors.dim,
    },
    pickerTrigger: {
      justifyContent: 'space-between',
      paddingHorizontal: theme.spacing(2.5),
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.deep,
    },
    footer: {
      minHeight: MIN_ROW_HEIGHT,
    },
    footerCopy: {
      ...sans('xs'),
      color: theme.colors.dim,
      flexShrink: 1,
    },
  };
});
