import { useT } from '@agimon-ai/po-core/native';
import {
  AudioLinesIcon,
  HelpIcon,
  ListIcon,
  TargetIcon,
  SlidersIcon,
  Progress,
  Switch,
  CheckIcon,
  ChevronRightIcon,
  LockIcon,
  selectionTick,
  fontOf,
  SheetList,
} from '@agimon-ai/po-native-components';
import type { ReactElement } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface SessionChoice {
  key: string;
  label: string;
  hint?: string;
  on: boolean;
  mono?: boolean;
  disabled?: boolean;
}

function modeIcon(id: string) {
  switch (id) {
    case 'voice-auto':
    case 'voice':
      return AudioLinesIcon;
    case 'plan':
      return ListIcon;
    case 'help':
      return HelpIcon;
    case 'goal':
      return TargetIcon;
    default:
      return SlidersIcon;
  }
}

/** Usage and mode switches stay in the menu, above the settings that open pickers. */
export function SessionOverview({
  contextPercent,
  cost,
  modes,
  onToggle,
}: {
  contextPercent: number | null;
  cost: number | null;
  modes: readonly SessionChoice[];
  onToggle: (id: string) => void;
}) {
  const t = useT();
  const styles = sessionChoicesStyles;
  const context = t('native.sessionOptions.context', 'Context');
  return (
    <>
      {contextPercent !== null || cost !== null ? (
        <View style={styles.usage}>
          {contextPercent !== null ? (
            <>
              <View style={styles.usageLine}>
                <Text style={styles.meta}>{context}</Text>
                <Text style={styles.meta}>
                  {t('native.sessionOptions.used', '{percent}% used', { percent: String(Math.round(contextPercent)) })}
                </Text>
              </View>
              <Progress label={context} value={contextPercent} max={100} />
            </>
          ) : null}
          {cost !== null ? (
            <Text style={styles.meta}>
              {t('native.sessionOptions.sessionCost', '{cost} this session', { cost: `$${cost.toFixed(2)}` })}
            </Text>
          ) : null}
        </View>
      ) : null}
      {modes.length ? (
        <View style={styles.modeGroup}>
          <Text accessibilityRole="header" style={styles.modeHeading}>
            {t('native.sessionOptions.modes', 'Modes')}
          </Text>
          {modes.map((mode) => {
            const Icon = modeIcon(mode.key);
            return (
              <View key={mode.key} style={styles.modeRow}>
                <Icon size={18} color={mode.on ? 'green' : 'dim'} />
                <View style={styles.flex}>
                  <Text style={styles.optionLabel(mode.on, false, !!mode.disabled)}>{mode.label}</Text>
                  {mode.hint ? <Text style={styles.meta}>{mode.hint}</Text> : null}
                </View>
                <Switch
                  accessibilityLabel={mode.label}
                  value={mode.on}
                  disabled={mode.disabled}
                  onValueChange={() => onToggle(mode.key)}
                />
              </View>
            );
          })}
        </View>
      ) : null}
    </>
  );
}

/** A setting that opens its options, or a read-only fact when there is nothing to press. */
export function SessionOptionRow({
  label,
  value,
  mono = false,
  first = false,
  onPress,
}: {
  label: string;
  value: string;
  mono?: boolean;
  first?: boolean;
  onPress?: () => void;
}) {
  const content = (
    <>
      <Text style={sessionChoicesStyles.itemLabel}>{label}</Text>
      <Text style={mono ? sessionChoicesStyles.valueMono : sessionChoicesStyles.value}>{value}</Text>
    </>
  );
  if (!onPress) {
    return (
      <View
        accessible
        accessibilityLabel={`${label}, ${value}`}
        style={[sessionChoicesStyles.item, !first && sessionChoicesStyles.divider]}
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${value}`}
      onPress={onPress}
      style={({ pressed }) => [
        sessionChoicesStyles.item,
        !first && sessionChoicesStyles.divider,
        pressed && sessionChoicesStyles.pressed,
      ]}
    >
      {content}
      <ChevronRightIcon size={16} color="faint" />
    </Pressable>
  );
}

/** Shared runtime/story content root. Never place this beneath SheetContent. */
export function SessionChoicesView({
  title,
  onBack,
  choices = [],
  onPick,
  header,
  footer,
  empty,
  keep,
  offline,
  readOnly,
  status,
  notice,
}: {
  title: string;
  onBack?: () => void;
  choices?: readonly SessionChoice[];
  onPick?: (key: string) => void;
  header?: ReactElement;
  footer?: ReactElement;
  empty?: ReactElement;
  /** Unsaved picks: a prompt arriving leaves the sheet open with a note. */
  keep?: boolean;
  offline?: boolean;
  readOnly?: boolean;
  status?: string;
  notice?: ReactElement;
}) {
  const t = useT();
  return (
    <SheetList
      listKey={title}
      keep={keep}
      data={choices}
      keyExtractor={(choice) => choice.key}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentContainerStyle={sessionChoicesStyles.body}
      ListHeaderComponent={
        <>
          <View style={sessionChoicesStyles.head}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('native.sessionChoices.back', 'Back to session options')}
              onPress={onBack}
              disabled={!onBack}
              style={[sessionChoicesStyles.back, !onBack && sessionChoicesStyles.hidden]}
            >
              <View style={sessionChoicesStyles.flip}>
                <ChevronRightIcon size={18} color="hi" />
              </View>
            </Pressable>
            <Text style={sessionChoicesStyles.title} accessibilityRole="header">
              {title}
            </Text>
            <View style={[sessionChoicesStyles.back, sessionChoicesStyles.hidden]} />
          </View>
          <View
            style={[
              sessionChoicesStyles.controls,
              title === t('native.sessionOptions.model', 'Model') && sessionChoicesStyles.searchGap,
            ]}
          >
            {offline ? (
              <View style={sessionChoicesStyles.item}>
                <LockIcon size={18} color="dim" />
                <Text accessibilityLiveRegion="polite" style={[sessionChoicesStyles.meta, sessionChoicesStyles.flex]}>
                  {t('native.sessionOptions.offline', 'Offline. Reconnect to change settings.')}
                </Text>
              </View>
            ) : null}
            {status ? (
              <Text accessibilityLiveRegion="polite" style={sessionChoicesStyles.provenance}>
                {status}
              </Text>
            ) : null}
            {notice}
            {header}
          </View>
        </>
      }
      ListEmptyComponent={empty}
      ListFooterComponent={footer ? <View style={sessionChoicesStyles.footer}>{footer}</View> : undefined}
      renderItem={({ item: choice, index }) => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={choice.hint ? `${choice.label}, ${choice.hint}` : choice.label}
          accessibilityState={{ selected: choice.on, disabled: Boolean(offline || readOnly || choice.disabled) }}
          disabled={offline || readOnly || choice.disabled}
          onPress={() => {
            if (!offline && !readOnly && !choice.disabled && onPick) {
              selectionTick();
              onPick(choice.key);
            }
          }}
          style={({ pressed }) => [
            sessionChoicesStyles.item,
            sessionChoicesStyles.choiceBorder(index === 0, index === choices.length - 1),
            pressed && sessionChoicesStyles.pressed,
          ]}
        >
          <View style={sessionChoicesStyles.flex}>
            <Text
              style={sessionChoicesStyles.optionLabel(
                choice.on,
                choice.mono === true,
                Boolean(offline || readOnly || choice.disabled),
              )}
            >
              {choice.label}
            </Text>
            {choice.hint ? <Text style={sessionChoicesStyles.meta}>{choice.hint}</Text> : null}
          </View>
          {choice.on ? <CheckIcon size={18} color="green" /> : null}
        </Pressable>
      )}
    />
  );
}

export const sessionChoicesStyles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    provenance: {
      ...text('sm', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.sm,
      paddingVertical: theme.spacing(3),
    },
    flex: { flex: 1 },
    hidden: { opacity: 0 },
    flip: { transform: [{ rotate: '180deg' }] },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingHorizontal: theme.spacing(3),
      marginHorizontal: -theme.spacing(4),
      paddingBottom: theme.spacing(2),
    },
    controls: { paddingTop: theme.spacing(4) },
    searchGap: { paddingBottom: theme.spacing(3) },
    footer: { paddingTop: theme.spacing(3) },
    back: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    title: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1, textAlign: 'center' },
    body: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(4) },
    usage: {
      gap: theme.spacing(2),
      padding: theme.spacing(4),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    usageLine: { flexDirection: 'row', justifyContent: 'space-between' },
    modeGroup: {
      paddingVertical: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    modeHeading: {
      ...text('sm', theme.colors.dim),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2),
    },
    modeRow: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 46,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(1),
    },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    item: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      minHeight: 52,
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    choiceBorder: (first: boolean, last: boolean) => ({
      borderColor: theme.colors['border-soft'],
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderTopWidth: first ? 1 : StyleSheet.hairlineWidth,
      borderBottomWidth: last ? 1 : 0,
      borderTopLeftRadius: first ? theme.borderRadius.lg : 0,
      borderTopRightRadius: first ? theme.borderRadius.lg : 0,
      borderBottomLeftRadius: last ? theme.borderRadius.lg : 0,
      borderBottomRightRadius: last ? theme.borderRadius.lg : 0,
    }),
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    pressed: { backgroundColor: theme.colors['tint-green'] },
    itemLabel: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium, flex: 1 },
    value: { ...text('base', theme.colors.dim), maxWidth: 170 },
    valueMono: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), maxWidth: 170 },
    meta: text('sm', theme.colors.dim),
    optionLabel: (on: boolean, mono: boolean, disabled: boolean) => ({
      ...text('base', disabled ? theme.colors.dim : on ? theme.colors.hi : theme.colors.text),
      fontWeight: on ? theme.fontWeight.semibold : theme.fontWeight.regular,
      ...(mono ? { fontFamily: fontOf(theme.fontFamily.mono) } : {}),
    }),
    waiting: { alignItems: 'center', paddingVertical: theme.spacing(6) },
    apply: {
      alignItems: 'center',
      paddingVertical: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.green,
    },
    applyText: { ...text('base', theme.colors['on-selected']), fontWeight: theme.fontWeight.semibold },
  };
});
