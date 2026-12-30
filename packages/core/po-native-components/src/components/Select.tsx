import { useT } from '@agimon-ai/po-core/native';
import { useState } from 'react';
import { Pressable, type StyleProp, Text, View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CheckIcon, ChevronDownIcon, RefreshIcon, SearchIcon } from '../icons/icons';
import { fontOf } from '../lib/fonts';
import { selectionTick } from '../lib/haptics';
import { AgentAvatar } from './AgentAvatar';
import { Button } from './Button';
import { Input } from './Input';
import { SheetFrame } from './SheetFrame';

const MIN_ROW_HEIGHT = 44;
const DISABLED_OPACITY = 0.4;
/** A long value gives way to the row's title rather than pushing it off screen. */
const MAX_VALUE_WIDTH = 180;

export interface SelectOption {
  value: string;
  label: string;
  /** Options sharing a group sit under one heading, in the order the groups first appear. */
  group?: string;
  /** A quieter line under the label. */
  detail?: string;
}

export interface SelectProps {
  options: readonly SelectOption[];
  /** The chosen value; unset or unknown shows the placeholder. */
  value?: string;
  onValueChange: (value: string) => void;
  /** The sheet's heading and the trigger's accessible name, such as "Narration engine". */
  title: string;
  placeholder?: string;
  /** Offer a way back to no value, such as "Use the default". Shown only with onClear. */
  clearLabel?: string;
  onClear?: () => void;
  disabled?: boolean;
  /** Shows a search field over a long list, such as "Search profiles". */
  searchPlaceholder?: string;
  /** Each option leads with initials, as people and agents do. */
  avatars?: boolean;
  /** A reload button in the sheet's header, for options read from elsewhere. */
  onRefresh?: () => void;
  /** Start with the sheet up, as a story shows it. */
  defaultOpen?: boolean;
  style?: StyleProp<ViewStyle>;
}

/**
 * The web Select as a phone picker: the current value and a chevron, which open a bottom sheet of
 * the options, grouped, with a tick on the chosen one. Choosing ticks once and closes the sheet.
 */
export function Select({
  options,
  value,
  onValueChange,
  title,
  placeholder: placeholderProp,
  clearLabel,
  onClear,
  disabled = false,
  searchPlaceholder,
  avatars = false,
  onRefresh,
  defaultOpen = false,
  style,
}: SelectProps) {
  const t = useT();
  const placeholder = placeholderProp ?? t('nativeComponents.select.placeholder', 'Choose');
  const [open, setOpen] = useState(defaultOpen);
  const [query, setQuery] = useState('');
  const close = () => {
    setOpen(false);
    setQuery('');
  };
  const chosen = options.find((option) => option.value === value);
  const needle = query.trim().toLowerCase();
  const shown = needle
    ? options.filter((option) => `${option.label} ${option.detail ?? ''}`.toLowerCase().includes(needle))
    : options;
  const groups = [...new Set(shown.map((option) => option.group))];
  return (
    <>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={title}
        accessibilityValue={{ text: chosen?.label ?? placeholder }}
        accessibilityState={{ disabled, expanded: open }}
        disabled={disabled}
        hitSlop={8}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [styles.trigger, pressed && styles.pressed, disabled && styles.disabled, style]}
      >
        <Text numberOfLines={1} style={chosen ? styles.value : styles.placeholder}>
          {chosen?.label ?? placeholder}
        </Text>
        <ChevronDownIcon size={14} color="faint" />
      </Pressable>
      <SheetFrame open={open} onClose={close}>
        <View style={styles.sheet}>
          <View style={styles.head}>
            <Text accessibilityRole="header" style={styles.title}>
              {title}
            </Text>
            {onRefresh === undefined ? null : (
              <Button
                variant="ghost"
                size="icon-md"
                accessibilityLabel={t('nativeComponents.select.reload', 'Reload {title}', { title })}
                onPress={onRefresh}
              >
                <RefreshIcon size={18} />
              </Button>
            )}
          </View>
          {searchPlaceholder === undefined ? null : (
            <View>
              <Input
                value={query}
                onChangeText={setQuery}
                placeholder={searchPlaceholder}
                accessibilityLabel={searchPlaceholder}
                autoCapitalize="none"
                returnKeyType="search"
                style={styles.search}
              />
              <View pointerEvents="none" style={styles.searchIcon}>
                <SearchIcon size={16} color="faint" />
              </View>
            </View>
          )}
          {needle && shown.length === 0 ? (
            <Text style={styles.detail}>{t('nativeComponents.select.noMatches', 'No matches.')}</Text>
          ) : null}
          {groups.map((group) => (
            <View key={group ?? ''} accessibilityRole="radiogroup" style={styles.group}>
              {group === undefined ? null : <Text style={styles.groupLabel}>{group}</Text>}
              <View style={styles.card}>
                {shown
                  .filter((option) => option.group === group)
                  .map((option, index, rows) => {
                    const selected = option.value === value;
                    return (
                      <Pressable
                        key={option.value}
                        accessibilityRole="radio"
                        accessibilityState={{ checked: selected }}
                        onPress={() => {
                          selectionTick();
                          close();
                          if (!selected) onValueChange(option.value);
                        }}
                        style={({ pressed }) => [
                          styles.option,
                          index < rows.length - 1 && styles.divider,
                          pressed && styles.pressed,
                        ]}
                      >
                        {avatars ? <AgentAvatar name={option.label} seed={option.value} /> : null}
                        <View style={styles.optionText}>
                          <Text style={[styles.optionLabel, selected && styles.selected]}>{option.label}</Text>
                          {option.detail ? <Text style={styles.detail}>{option.detail}</Text> : null}
                        </View>
                        <View style={styles.tick}>{selected ? <CheckIcon size={18} color="green" /> : null}</View>
                      </Pressable>
                    );
                  })}
              </View>
            </View>
          ))}
          {onClear === undefined ? null : (
            <Button
              variant="ghost"
              size="md"
              onPress={() => {
                close();
                onClear();
              }}
            >
              {clearLabel ?? t('nativeComponents.select.clear', 'Clear')}
            </Button>
          )}
        </View>
      </SheetFrame>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const text = (size: 'sm' | 'base' | 'lg') => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
  });
  return {
    trigger: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1.5),
      minHeight: MIN_ROW_HEIGHT,
      borderRadius: theme.borderRadius.md,
    },
    pressed: { opacity: 0.6 },
    disabled: { opacity: DISABLED_OPACITY },
    value: { ...text('sm'), color: theme.colors.text, maxWidth: MAX_VALUE_WIDTH },
    placeholder: { ...text('sm'), color: theme.colors.faint, maxWidth: MAX_VALUE_WIDTH },
    sheet: {
      gap: theme.spacing(4),
      paddingHorizontal: theme.spacing(5),
      paddingTop: theme.spacing(1),
      paddingBottom: theme.spacing(4),
    },
    head: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: MIN_ROW_HEIGHT },
    title: { ...text('lg'), color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
    search: { paddingLeft: theme.spacing(9) },
    searchIcon: { position: 'absolute', left: theme.spacing(3), top: 0, bottom: 0, justifyContent: 'center' },
    group: { gap: theme.spacing(2) },
    groupLabel: { ...text('sm'), color: theme.colors.dim, fontWeight: theme.fontWeight.semibold },
    card: {
      overflow: 'hidden',
      borderRadius: theme.borderRadius.lg,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.panel,
    },
    option: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      gap: theme.spacing(3),
      minHeight: MIN_ROW_HEIGHT,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    optionText: { flex: 1, minWidth: 0, gap: 2 },
    optionLabel: { ...text('base'), color: theme.colors.hi, fontWeight: theme.fontWeight.medium },
    selected: { color: theme.colors.green },
    detail: { ...text('sm'), color: theme.colors.dim, lineHeight: theme.lineHeightRelaxed.sm },
    tick: { width: 18, paddingTop: 2 },
  };
});
