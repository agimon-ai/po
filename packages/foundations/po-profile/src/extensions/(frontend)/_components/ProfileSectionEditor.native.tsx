import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, Input, Label, LockIcon, Panel, Select, Textarea } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import {
  prepareSectionSave,
  profileSectionCopy,
  sectionIsDirty,
  type ProfileSectionEditorProps,
  type SectionField,
} from './profileSectionTypes';

function StatusLine({ status, message, onReload }: Pick<ProfileSectionEditorProps, 'status' | 'message' | 'onReload'>) {
  const t = useT();
  if (status === 'conflict') {
    return (
      <View style={styles.conflict}>
        <Text style={styles.body}>
          <Text style={styles.strong}>{t('profile.ui.theFileChanged', 'The file changed.')}</Text>
          {message ??
            t(
              'profile.ui.changesKeptReloadBeforeSaving',
              'Your changes are kept here. Reload to see the latest version before saving.',
            )}
        </Text>
        {onReload ? (
          <Button variant="outline" size="sm" style={styles.action} onPress={onReload}>
            {t('profile.ui.reloadLatest', 'Reload latest')}
          </Button>
        ) : null}
      </View>
    );
  }
  if (status === 'failed') {
    return (
      <Text style={styles.error}>
        {message ??
          t(
            'profile.ui.sectionSaveFailedChangesKept',
            'Po could not save this section. Your changes are still here. Try again.',
          )}
      </Text>
    );
  }
  if (status === 'saving') return <Text style={styles.dim}>{t('profile.ui.savingCopy', 'Saving…')}</Text>;
  if (status === 'saved')
    return (
      <Text style={styles.saved}>
        {t('profile.ui.savedChangesApplyToNewSessions', 'Saved. Changes apply to new sessions.')}
      </Text>
    );
  return <Text style={styles.dim}>{t('profile.ui.changesApplyToNewSessions', 'Changes apply to new sessions.')}</Text>;
}

function FieldControl({
  field,
  value,
  error,
  disabled,
  onChange,
}: {
  field: SectionField;
  value: string;
  error?: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const t = useT();
  if (field.kind === 'select') {
    return (
      <Select
        title={field.label}
        options={field.options ?? []}
        value={value === '' ? undefined : value}
        onValueChange={onChange}
        clearLabel={field.clearLabel}
        onClear={field.clearLabel ? () => onChange('') : undefined}
        placeholder={field.clearLabel ?? t('profile.ui.choose', 'Choose')}
        disabled={disabled}
        style={[styles.selectTrigger, error !== undefined && styles.selectInvalid]}
      />
    );
  }
  const shared = {
    value,
    disabled,
    invalid: error !== undefined,
    placeholder: field.placeholder,
    accessibilityLabel: field.label,
    accessibilityHint: error,
    onChangeText: onChange,
  };
  if (field.kind === 'textarea') {
    return <Textarea {...shared} rows={field.rows ?? 3} autoCapitalize="sentences" />;
  }
  return (
    <Input
      {...shared}
      autoCapitalize={field.key === 'displayName' ? 'words' : 'none'}
      autoCorrect={field.key === 'displayName'}
      keyboardType={field.rule === 'number' ? 'number-pad' : 'default'}
      style={field.mono ? styles.mono : undefined}
    />
  );
}

/** One section's form on the phone. It draws the draft and reports intent: the caller owns saving and what saved means. */
export function ProfileSectionEditor(props: ProfileSectionEditorProps) {
  const t = useT();
  const { values, baseline, errors = {}, status, message, fixedRows } = props;
  const section = profileSectionCopy(props.section, t);
  const dirty = sectionIsDirty(section, values, baseline);
  const locked = status === 'saving' || status === 'conflict';

  const submit = () => {
    if (locked) return;
    const result = prepareSectionSave(section, values, baseline, t);
    if (result.ok) props.onSave();
    else if (Object.keys(result.errors).length > 0) props.onInvalid(result.errors);
  };

  return (
    <Panel>
      <View style={styles.heading}>
        <Text accessibilityRole="header" style={styles.title}>
          {section.title}
        </Text>
        <Text style={styles.dim}>{section.description}</Text>
      </View>
      <View style={styles.bodySection}>
        {fixedRows?.length ? (
          <View style={styles.fixed}>
            {fixedRows.map((row, index) => (
              <View key={row.label} style={[styles.fixedRow, index > 0 && styles.divider]}>
                <View style={styles.fixedLabel}>
                  <LockIcon size={13} color="dim" />
                  <Text style={styles.dim}>{row.label}</Text>
                </View>
                <Text style={styles.fixedValue}>{row.value}</Text>
              </View>
            ))}
          </View>
        ) : null}
        {section.fields.map((field) => {
          const error = errors[field.key];
          return (
            <View key={field.key} style={styles.field}>
              <Label>{field.label}</Label>
              <FieldControl
                field={field}
                value={values[field.key] ?? ''}
                error={error}
                disabled={locked}
                onChange={(value) => props.onChange(field.key, value)}
              />
              {error ? (
                <Text style={styles.error}>{error}</Text>
              ) : field.help ? (
                <Text style={styles.dim}>{field.help}</Text>
              ) : null}
            </View>
          );
        })}
        <View accessibilityLiveRegion="polite">
          <StatusLine status={status} message={message} onReload={props.onReload} />
        </View>
      </View>
      <View style={styles.actions}>
        <Button variant="outline" size="lg" style={styles.actionButton} onPress={props.onCancel}>
          {t('profile.ui.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          size="lg"
          style={styles.actionButton}
          disabled={!dirty || locked}
          loading={status === 'saving'}
          loadingLabel={t('profile.ui.saving', 'Saving')}
          onPress={submit}
        >
          {t('profile.ui.save', 'Save')}
        </Button>
      </View>
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => ({
  heading: { gap: theme.spacing(1), padding: theme.spacing(4) },
  bodySection: {
    gap: theme.spacing(4),
    padding: theme.spacing(4),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  field: { gap: theme.spacing(1.5) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.hi,
  },
  strong: { fontWeight: theme.fontWeight.semibold },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  saved: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.green,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  mono: { fontFamily: fontOf(theme.fontFamily.mono) },
  selectTrigger: {
    justifyContent: 'space-between',
    borderRadius: theme.borderRadius.DEFAULT,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
    paddingHorizontal: theme.spacing(2.5),
  },
  selectInvalid: { borderColor: theme.colors['edge-red'] },
  fixed: {
    borderRadius: theme.borderRadius.md,
    backgroundColor: theme.colors.deep,
  },
  fixedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3.5),
    paddingVertical: theme.spacing(2.5),
  },
  fixedLabel: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  fixedValue: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
    flexShrink: 1,
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  conflict: {
    gap: theme.spacing(3),
    padding: theme.spacing(3.5),
    borderWidth: 1,
    borderRadius: theme.borderRadius.md,
    borderColor: theme.colors['edge-yellow'],
    backgroundColor: theme.colors['tint-yellow'],
  },
  action: { alignSelf: 'flex-start', backgroundColor: theme.colors.panel },
  actions: {
    flexDirection: 'row',
    gap: theme.spacing(2.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  actionButton: { flex: 1 },
}));
