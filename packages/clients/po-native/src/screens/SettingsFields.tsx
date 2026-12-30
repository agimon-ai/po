import { t } from '@agimon-ai/po-core/native';
import {
  Badge,
  Button,
  CheckIcon,
  Dot,
  fontOf,
  Input,
  LockIcon,
  Select,
  type SelectOption,
  Switch,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Row } from './SettingsScreen';

/*
 * The field rows every Settings section page composes: a select that opens the kit's options sheet,
 * the platform switch, a full-width text field, a radio card, and the pinned bar for unsaved edits.
 */

/**
 * Where a value came from, said only when it matters. Inherited values read as quiet text (from Global, or from
 * the computer at a workspace); a workspace's own value and a pending edit keep their tone.
 */
export function OriginBadge({
  kind,
  computer,
}: {
  kind: 'from-global' | 'from-host' | 'set-here' | 'unsaved';
  /** The computer a workspace inherits from; "this computer" when unnamed. */
  computer?: string;
}) {
  if (kind === 'from-global')
    return <Text style={styles.origin}>{t('native.fields.origin.fromGlobal', 'From Global')}</Text>;
  if (kind === 'from-host')
    return (
      <Text style={styles.origin}>
        {computer
          ? t('native.fields.origin.fromComputer', 'From {computer}', { computer })
          : t('native.fields.origin.fromThisComputer', 'From this computer')}
      </Text>
    );
  if (kind === 'set-here')
    return <Badge tone="magenta">{t('native.fields.origin.setHere', 'Set for this workspace')}</Badge>;
  return <Badge tone="magenta">{t('native.fields.origin.unsaved', 'Unsaved')}</Badge>;
}

/** A select field: the kit Select on the right; tapping it opens the options sheet. */
export function SelectRow({
  title,
  value,
  placeholder,
  options,
  onValueChange,
  clearLabel,
  onClear,
  badge,
  disabled = false,
  last = false,
}: {
  title: string;
  value?: string;
  placeholder?: string;
  options: readonly SelectOption[];
  onValueChange: (value: string) => void;
  clearLabel?: string;
  onClear?: () => void;
  badge?: ReactNode;
  disabled?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.row, !last && styles.divider]}>
      <View style={styles.rowText}>
        <Text style={styles.rowTitle}>{title}</Text>
        {badge}
      </View>
      <Select
        title={title}
        options={options}
        {...(value === undefined ? {} : { value })}
        {...(placeholder === undefined ? {} : { placeholder })}
        onValueChange={onValueChange}
        {...(clearLabel === undefined || onClear === undefined ? {} : { clearLabel, onClear })}
        disabled={disabled}
      />
    </View>
  );
}

/** A switch field: the kit Switch, jade when on. */
export function SwitchRow({
  title,
  description,
  value,
  onValueChange,
  disabled = false,
  badge,
  last = false,
}: {
  title: string;
  description?: string;
  value: boolean;
  onValueChange: (value: boolean) => void;
  disabled?: boolean;
  badge?: ReactNode;
  last?: boolean;
}) {
  return (
    <Row
      title={title}
      description={
        badge || description ? (
          <>
            {badge}
            {description ? <Text style={styles.rowValue}>{description}</Text> : null}
          </>
        ) : undefined
      }
      last={last}
    >
      <Switch value={value} onValueChange={onValueChange} disabled={disabled} accessibilityLabel={title} />
    </Row>
  );
}

/** A text or number field: label over a full-width input, because values like paths run long. */
export function FieldRow({
  title,
  detail,
  value,
  placeholder,
  onChangeText,
  mono = false,
  numeric = false,
  secure = false,
  badge,
  trailing,
  disabled = false,
  last = false,
}: {
  title: string;
  detail?: string;
  value?: string;
  placeholder?: string;
  onChangeText: (value: string) => void;
  mono?: boolean;
  numeric?: boolean;
  secure?: boolean;
  badge?: ReactNode;
  trailing?: ReactNode;
  disabled?: boolean;
  last?: boolean;
}) {
  return (
    <View style={[styles.field, !last && styles.divider]}>
      <View style={styles.inline}>
        <Text style={[styles.rowTitle, styles.flex]}>{title}</Text>
        {badge}
      </View>
      <View style={styles.inline}>
        <View style={styles.flex}>
          <Input
            value={value ?? ''}
            {...(placeholder === undefined ? {} : { placeholder })}
            onChangeText={onChangeText}
            accessibilityLabel={title}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            secureTextEntry={secure}
            keyboardType={numeric ? 'number-pad' : 'default'}
            disabled={disabled}
            style={mono ? styles.monoInput : undefined}
          />
        </View>
        {trailing}
      </View>
      {detail ? <Text style={styles.rowValue}>{detail}</Text> : null}
    </View>
  );
}

/** One choice of a card select: title, detail, and a tick on the chosen one. */
export function CardOption({
  title,
  detail,
  selected = false,
  onPress,
  disabled = false,
  last = false,
}: {
  title: string;
  detail?: ReactNode;
  selected?: boolean;
  onPress: () => void;
  disabled?: boolean;
  last?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [styles.row, styles.cardOption, !last && styles.divider, pressed && styles.pressed]}
    >
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, selected && styles.selectedTitle]}>{title}</Text>
        {typeof detail === 'string' ? <Text style={styles.rowValue}>{detail}</Text> : detail}
      </View>
      <View style={styles.tick}>{selected ? <CheckIcon size={18} color="green" /> : null}</View>
    </Pressable>
  );
}

/** A quiet line under a group: where a value is saved, what happens next. */
export function Note({ children }: { children: ReactNode }) {
  return <Text style={styles.note}>{children}</Text>;
}

/** A key the reader cannot change at this scope: a faint lock and why, not a disabled control alone. */
export function LockedBadge({ reason }: { reason: string }) {
  return (
    <View style={styles.inline}>
      <LockIcon size={12} color="dim" />
      <Text style={styles.rowValue}>{reason}</Text>
    </View>
  );
}

/** A row's secondary line, for details composed of more than one line. */
export function Hint({ children }: { children: ReactNode }) {
  return <Text style={styles.rowValue}>{children}</Text>;
}

export function Mono({ children }: { children: ReactNode }) {
  return <Text style={styles.mono}>{children}</Text>;
}

/** Unsaved edits on a section page: pinned above the home indicator until saved or discarded. */
export function SaveBar({
  count,
  busy,
  onSave,
  onDiscard,
}: {
  count: number;
  busy: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  if (count === 0) return null;
  return (
    <View style={styles.saveBar}>
      <Dot tone="magenta" />
      <Text style={[styles.rowValue, styles.flex]}>
        {count === 1
          ? t('native.fields.unsavedOne', '{count} unsaved change', { count })
          : t('native.fields.unsavedMany', '{count} unsaved changes', { count })}
      </Text>
      <Button variant="ghost" size="sm" disabled={busy} onPress={onDiscard}>
        {t('native.fields.discard', 'Discard')}
      </Button>
      <Button
        variant="primary"
        size="sm"
        loading={busy}
        loadingLabel={t('native.common.saving', 'Saving')}
        onPress={onSave}
      >
        {t('native.fields.save', 'Save')}
      </Button>
    </View>
  );
}

/** A loading or failed page, said in one card the way the web's state rows are. */
export function StateRow({
  title,
  description,
  onRetry,
}: {
  title: string;
  description?: string;
  onRetry?: () => void;
}) {
  return (
    <Row title={title} {...(description ? { description } : {})} last>
      {onRetry ? (
        <Button variant="outline" size="sm" onPress={onRetry}>
          {t('native.common.tryAgain', 'Try again')}
        </Button>
      ) : null}
    </Row>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const mono = fontOf(theme.fontFamily.mono);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    origin: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      minHeight: 44,
    },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    cardOption: { alignItems: 'flex-start' },
    field: {
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2, alignItems: 'flex-start' },
    rowTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    selectedTitle: { color: theme.colors.green },
    rowValue: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    mono: { ...text('sm', theme.colors.dim), fontFamily: mono },
    monoInput: { fontFamily: mono },
    tick: { width: 18, paddingTop: 2 },
    inline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    note: {
      ...text('sm', theme.colors.dim),
      lineHeight: theme.lineHeightRelaxed.sm,
      paddingHorizontal: theme.spacing(1),
    },
    saveBar: {
      position: 'absolute',
      left: theme.spacing(3),
      right: theme.spacing(3),
      bottom: theme.spacing(8),
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingLeft: theme.spacing(4),
      paddingRight: theme.spacing(2),
      paddingVertical: theme.spacing(2),
      backgroundColor: theme.colors.panel,
      borderRadius: 14,
      borderWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors.border,
    },
  };
});
