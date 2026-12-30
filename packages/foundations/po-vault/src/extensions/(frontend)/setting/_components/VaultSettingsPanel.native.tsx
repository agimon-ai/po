import { type SettingsPanelProps, useT } from '@agimon-ai/po-core/native';
import { Button, Input, Panel, SectionLabel, fontOf } from '@agimon-ai/po-native-components';
import { Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../../types/unistyles.native';
import { entryId, overrideHint } from '../_lib/vaultSettingsModel';
import { useVaultSettings } from './useVaultSettings';
import { VaultSettingsView } from './VaultSettingsView.native';

export function VaultSettingsPanel(props: SettingsPanelProps) {
  const t = useT();
  const { slot, accounts, environmentView, ...state } = useVaultSettings(props, t);
  const { dialog, environmentLabel: environment = '', busy, notice } = state;
  const override = dialog?.kind === 'replace' && dialog.entry.inherited ? dialog.entry : undefined;
  const title = t('vault.ui.override', 'Override in {environment}', { environment });
  const save = t('vault.ui.saveHere', 'Save in {environment}', { environment });
  const label = t('vault.ui.newValue', 'New value');
  const disabled = busy || !state.canManage || !state.draft.value;
  if (notice)
    return (
      <Panel style={styles.panel}>
        <SectionLabel>{t('vault.ui.changedHere', 'Change in {environment}', { environment })}</SectionLabel>
        <Text accessibilityRole="alert" style={styles.text}>
          {notice}
        </Text>
        <Button size="lg" variant="primary" onPress={state.onRetry}>
          {t('vault.ui.reload', 'Reload')}
        </Button>
      </Panel>
    );
  if (override)
    return (
      <Panel style={styles.panel}>
        <SectionLabel>{title}</SectionLabel>
        <Text style={styles.text}>{entryId(override)}</Text>
        <Text style={styles.text}>{overrideHint(environment, t)}</Text>
        <Input
          accessibilityLabel={label}
          placeholder={label}
          secureTextEntry
          autoCapitalize="none"
          autoCorrect={false}
          disabled={busy}
          value={state.draft.value}
          onChangeText={(value) => state.onDraftChange('value', value)}
        />
        {state.draftError && (
          <Text accessibilityRole="alert" style={styles.text}>
            {state.draftError.message}
          </Text>
        )}
        <Button size="lg" variant="primary" disabled={disabled} onPress={state.onSubmit}>
          {save}
        </Button>
        <Button size="lg" disabled={busy} onPress={state.onCancel}>
          {t('vault.ui.cancel', 'Cancel')}
        </Button>
      </Panel>
    );
  return (
    <>
      {props.renderSlot?.('vault.environment', slot)}
      {accounts && props.renderSlot?.('vault.accounts', accounts)}
      {environmentView !== 'detail' && <VaultSettingsView {...state} sharedSearch={environmentView === 'browse'} />}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  panel: { padding: theme.spacing(4), gap: theme.spacing(3) },
  text: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.base, color: theme.colors.text },
}));
