import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf, Input, Label, Panel, Select } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PERSONA_PRESETS } from '../../../constants/personaPresets';
import type {} from '../../../types/unistyles.native';
import { canCreateProfile, type NewProfileFormProps, PROFILE_ALIAS_MAX, PROFILE_NAME_MAX } from './profileCreateTypes';

const personalities = PERSONA_PRESETS.map(({ id, label, description }) => ({ value: id, label, detail: description }));

export function NewProfileForm({ value, pending, error, onChange, onCreate, onCancel }: NewProfileFormProps) {
  const t = useT();
  const choice = PERSONA_PRESETS.find(({ id }) => id === value.preset);
  return (
    <Panel>
      <View style={styles.header}>
        <Text accessibilityRole="header" style={styles.title}>
          {t('profile.ui.newCoordinatorProfile', 'New coordinator profile')}
        </Text>
        <Text style={styles.dim}>
          {t(
            'profile.ui.saveAPersonalProfileOnThisComputerThisDoes',
            'Save a personal profile on this computer. This does not start a session or change your default.',
          )}
        </Text>
      </View>
      <View style={styles.body}>
        <View style={styles.field}>
          <Label>{t('profile.ui.displayName', 'Display name')}</Label>
          <Input
            accessibilityLabel={t('profile.ui.displayName', 'Display name')}
            // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
            placeholder="Rhea"
            autoCapitalize="words"
            maxLength={PROFILE_NAME_MAX}
            value={value.displayName}
            disabled={pending}
            onChangeText={(displayName) => onChange({ ...value, displayName })}
          />
        </View>
        <View style={styles.field}>
          <Label>{t('profile.ui.profileId', 'Profile ID')}</Label>
          <Input
            accessibilityLabel={t('profile.ui.profileId', 'Profile ID')}
            // no-untranslated-jsx: ignore - Example profile names and handles are content, not interface labels.
            placeholder="rhea"
            autoCapitalize="none"
            autoCorrect={false}
            maxLength={PROFILE_ALIAS_MAX}
            value={value.alias}
            disabled={pending}
            style={styles.mono}
            onChangeText={(alias) => onChange({ ...value, alias })}
          />
          <Text style={styles.dim}>
            {t('profile.ui.lowercaseLettersNumbersAndHyphens', 'Lowercase letters, numbers, and hyphens.')}
          </Text>
        </View>
        <View style={styles.field}>
          <Label>{t('profile.ui.personality', 'Personality')}</Label>
          <Select
            title={t('profile.ui.personality', 'Personality')}
            options={personalities}
            value={value.preset}
            disabled={pending}
            style={styles.selectTrigger}
            onValueChange={(id) => {
              const preset = PERSONA_PRESETS.find((item) => item.id === id);
              if (preset) onChange({ ...value, preset: preset.id });
            }}
          />
          {choice ? <Text style={styles.dim}>{choice.description}</Text> : null}
        </View>
        {error ? (
          <Text accessibilityRole="alert" style={styles.error}>
            {error}
          </Text>
        ) : null}
      </View>
      <View style={styles.footer}>
        <Button variant="outline" size="lg" style={styles.footerButton} onPress={onCancel} disabled={pending}>
          {t('profile.ui.cancel', 'Cancel')}
        </Button>
        <Button
          variant="primary"
          size="lg"
          style={styles.footerButton}
          loading={pending}
          loadingLabel={t('profile.ui.creatingProfile', 'Creating profile')}
          disabled={!canCreateProfile(value)}
          onPress={onCreate}
        >
          {t('profile.ui.createProfile', 'Create profile')}
        </Button>
      </View>
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => ({
  header: { gap: theme.spacing(1), padding: theme.spacing(4) },
  body: {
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
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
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
  footer: {
    flexDirection: 'row',
    gap: theme.spacing(2.5),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(3.5),
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: theme.colors['border-soft'],
  },
  footerButton: { flex: 1 },
}));
