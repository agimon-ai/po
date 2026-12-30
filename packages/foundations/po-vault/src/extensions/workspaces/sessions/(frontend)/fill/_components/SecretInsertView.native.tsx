import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  fontOf,
  Input,
  Label,
  ListRow,
  SheetBody,
  SheetDescription,
  SheetFooter,
  Spinner,
  Switch,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { SecretDraftField, SecretPickerViewProps } from '../../../../../../types/vaultSecrets';
import { secretReference } from '../_lib/secretModel';

const fields = (
  t: ReturnType<typeof useT>,
): Record<SecretDraftField, { label: string; hint?: string; placeholder?: string }> => ({
  name: { label: t('vault.ui.name', 'Name'), placeholder: 'GITHUB_LOGIN' },
  value: { label: t('vault.ui.secret', 'Secret') },
  sites: {
    label: t('vault.ui.sites', 'Sites'),
    hint: t('vault.ui.nativeSitesHint', 'Where Po may type it. Separate several with commas.'),
    placeholder: 'github.com',
  },
  plugin: {
    label: t('vault.ui.verifyPlugin', 'Plugin package (optional)'),
    hint: t(
      'vault.ui.verifyPluginHint',
      'Allow this plugin to send the secret as a bearer token to the HTTPS site above for verification without another prompt in Default and environments that inherit it.',
    ),
  },
  iosApps: { label: t('vault.ui.iphoneAppsOptional', 'iPhone apps (optional)'), placeholder: 'com.example.app' },
  macApps: { label: t('vault.ui.macAppsOptional', 'Mac apps (optional)'), placeholder: 'com.example.desktop' },
});

/**
 * The phone's secret picker, a page of the composer's Insert sheet: tap a name to put its
 * `{{ secrets.NAME }}` in the message, or save a new secret and attach it.
 *
 * AVOID:
 * - Sending from here, or showing a value after it is typed.
 */
export function SecretInsertView({
  secrets,
  error,
  account,
  mode,
  draft,
  draftError,
  shareNew,
  busy,
  onPick,
  onAdd,
  onBack,
  onDraftChange,
  onShareNewChange,
  onSubmit,
  onRetry,
}: SecretPickerViewProps) {
  const t = useT();
  if (mode === 'add') {
    const field = (name: SecretDraftField) => {
      const { label, hint, placeholder } = fields(t)[name];
      const message = draftError?.field === name ? draftError.message : undefined;
      const help =
        name === 'name'
          ? t('vault.ui.referenceHint', 'Prompts use it as {reference}.', {
              reference: secretReference(draft.name || 'NAME'),
            })
          : hint;
      return (
        <View style={styles.field}>
          <Label>{label}</Label>
          <Input
            accessibilityLabel={label}
            autoCapitalize={name === 'name' ? 'characters' : 'none'}
            autoCorrect={false}
            secureTextEntry={name === 'value'}
            textContentType={name === 'value' ? 'password' : 'none'}
            placeholder={placeholder}
            value={draft[name] ?? ''}
            disabled={busy}
            onChangeText={(value) => onDraftChange(name, value)}
          />
          {message ? (
            <Text accessibilityRole="alert" style={styles.alert}>
              {message}
            </Text>
          ) : help ? (
            <Text style={styles.dim}>{help}</Text>
          ) : null}
        </View>
      );
    };
    return (
      <SheetBody>
        <SheetDescription>
          {shareNew && account
            ? t(
                'vault.ui.accountPickerSaveHint',
                'Saved encrypted in your Po account. Po types it only where you list.',
              )
            : t(
                'vault.ui.nativeDevicePickerSaveHint',
                'Saved encrypted on your computer. Po types it only where you list.',
              )}
        </SheetDescription>
        {field('name')}
        {field('value')}
        {field('sites')}
        {field('plugin')}
        {field('iosApps')}
        {field('macApps')}
        {account ? (
          <View style={styles.share}>
            <View style={styles.shareText}>
              <Label>{t('vault.ui.shareWithYourAccount', 'Share with your account')}</Label>
              <Text style={styles.dim}>
                {t('vault.ui.accountShareHint', 'Every Po signed in to your account can use it, including Po Cloud.')}
              </Text>
            </View>
            <Switch
              value={shareNew}
              disabled={busy}
              accessibilityLabel={t('vault.ui.shareWithYourAccount', 'Share with your account')}
              onValueChange={onShareNewChange}
            />
          </View>
        ) : null}
        {draftError?.field === 'form' ? (
          <Text accessibilityRole="alert" style={styles.alert}>
            {draftError.message}
          </Text>
        ) : null}
        <View style={styles.actions}>
          <Button variant="outline" disabled={busy} onPress={onBack}>
            {t('vault.ui.back', 'Back')}
          </Button>
          <Button variant="primary" disabled={busy} onPress={onSubmit}>
            {busy ? t('vault.ui.savingProgress', 'Saving…') : t('vault.ui.saveAndAttach', 'Save and attach')}
          </Button>
        </View>
      </SheetBody>
    );
  }

  return (
    <>
      <SheetBody>
        <SheetDescription>
          {t('vault.ui.nativePickerDescription', 'The agent gets its name, never the value')}
        </SheetDescription>
        {error ? (
          <View style={styles.error}>
            <Text style={styles.errorText}>{error}</Text>
            <Button variant="outline" size="sm" onPress={onRetry}>
              {t('vault.ui.retry', 'Retry')}
            </Button>
          </View>
        ) : secrets === undefined ? (
          <Spinner label={t('vault.ui.loadingSecretsProgress', 'Loading secrets…')} />
        ) : secrets.length === 0 ? (
          <Text style={styles.empty}>
            {t('vault.ui.nativeEmptyPickerDescription', 'No saved secrets yet. New secret saves one for later.')}
          </Text>
        ) : (
          <View style={styles.rows}>
            {secrets.map((secret, index) => (
              <View key={secret.name}>
                {index > 0 ? <View style={styles.separator} /> : null}
                <ListRow
                  accessibilityLabel={t('vault.ui.attachNamed', 'Attach {name}', { name: secret.name })}
                  onPress={() => onPick(secret.name)}
                  disclosure={false}
                  style={styles.row}
                  title={
                    <Text numberOfLines={1} style={styles.name}>
                      {secret.name}
                    </Text>
                  }
                  trailing={
                    secret.shared ? <Text style={styles.dim}>{t('vault.ui.shared', 'Shared')}</Text> : undefined
                  }
                />
              </View>
            ))}
          </View>
        )}
      </SheetBody>
      <SheetFooter>
        <Text style={styles.dim}>
          {secrets && secrets.length > 0
            ? t('vault.ui.savedCount', '{count} saved', { count: secrets.length })
            : t('vault.ui.typedOnlyWhereYouAllow', 'Typed only where you allow')}
        </Text>
        <Button variant={secrets?.length === 0 ? 'primary' : 'outline'} size="sm" onPress={onAdd}>
          {t('vault.ui.newSecret', 'New secret')}
        </Button>
      </SheetFooter>
    </>
  );
}

const styles = StyleSheet.create((theme) => {
  const small = {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  };
  return {
    rows: {
      borderTopWidth: StyleSheet.hairlineWidth,
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderColor: theme.colors['border-soft'],
    },
    row: { paddingHorizontal: theme.spacing(1) },
    separator: { height: StyleSheet.hairlineWidth, backgroundColor: theme.colors['border-soft'] },
    name: {
      color: theme.colors.hi,
      fontFamily: fontOf(theme.fontFamily.mono),
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.semibold,
    },
    dim: { ...small, color: theme.colors.dim },
    empty: { ...small, paddingVertical: theme.spacing(6), textAlign: 'center', color: theme.colors.dim },
    error: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      padding: theme.spacing(3),
      borderWidth: 1,
      borderRadius: theme.borderRadius.md,
      borderColor: theme.colors['edge-red'],
    },
    alert: { ...small, color: theme.colors.red },
    errorText: { ...small, flex: 1, color: theme.colors.red },
    field: { gap: theme.spacing(1.5) },
    share: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    shareText: { flex: 1, gap: theme.spacing(0.5) },
    actions: { flexDirection: 'row', justifyContent: 'flex-end', gap: theme.spacing(2) },
  };
});
