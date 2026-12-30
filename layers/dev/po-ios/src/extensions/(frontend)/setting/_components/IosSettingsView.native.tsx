import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  fontOf,
  Input,
  Panel,
} from '@agimon-ai/po-native-components';
import { useState, type ReactNode } from 'react';
import { KeyboardAvoidingView, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { IosSettingsViewProps } from '../../../../types/iosSettings';
import type {} from '../../../../types/unistyles.native';
import { poolFields, sameSetting } from '../_lib/settingsModel';

function Field({
  label,
  detail,
  savedLine,
  children,
}: {
  label: string;
  detail: string;
  savedLine?: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.field}>
      <Text style={styles.label}>{label}</Text>
      <Text style={styles.dim}>{detail}</Text>
      {savedLine ? <Text style={styles.dim}>{savedLine}</Text> : null}
      {children}
    </View>
  );
}

export function IosSettingsView({
  draft,
  savedDraft,
  status,
  loading,
  saving,
  dirty,
  conflict,
  notice,
  onChange: change,
  onSave,
  onDiscard,
  onReload,
}: IosSettingsViewProps) {
  const t = useT();
  const blocked = loading || saving;
  const [advanced, setAdvanced] = useState(false);
  const simulatorFields = poolFields(t).slice(0, 2);
  const advancedFields = poolFields(t).slice(2);
  const phones = [
    ...(status?.phones ?? []),
    ...Object.keys(draft.availability)
      .filter((udid) => !status?.phones.some((phone) => phone.udid === udid))
      .map((udid) => ({ udid, name: udid, paired: false, connected: false, leased: false })),
  ];
  const runtimes = status?.runtimes ?? [];
  const models = [
    ...new Map(
      runtimes
        .filter((runtime) => runtime.identifier === draft.runtime || !draft.runtime)
        .flatMap((runtime) => runtime.models)
        .map((model) => [model.identifier, model]),
    ).values(),
  ];
  const choiceLabel = (key: 'model' | 'runtime', value: string) => {
    if (!value) return t('ios.ui.automatic', 'Automatic');
    const found = (key === 'model' ? models : runtimes).find((item) => item.identifier === value);
    return found ? found.name : `${value} ${t('ios.ui.notDiscovered', '(not discovered)')}`;
  };
  const savedLabel = (value: string) => t('ios.ui.savedValue', 'Saved: {value}', { value });
  const noticeStyle =
    notice?.tone === 'error' ? styles.noticeError : notice?.tone === 'warning' ? styles.noticeWarning : styles.dim;
  const teamChanged = savedDraft !== undefined && !sameSetting('teamId', draft.teamId, savedDraft.teamId);
  return (
    <KeyboardAvoidingView behavior="padding" style={styles.phone}>
      <ScrollView contentContainerStyle={styles.page} keyboardShouldPersistTaps="handled">
        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.title}>
            {t('ios.guides.iOS', 'iOS')}
          </Text>
          <Text style={styles.body}>
            {t(
              'ios.ui.signingPhoneAvailabilityAndSimulatorPoolsFor',
              'Signing, phone availability and simulator pools for every workspace on this computer.',
            )}
          </Text>
          {notice?.text ? (
            <Text accessibilityLiveRegion="polite" style={noticeStyle}>
              {notice.text}
            </Text>
          ) : null}
          <Text style={styles.dim}>
            {status?.applied
              ? t(
                  'ios.ui.activeConfiguration',
                  'Active service: Team ID {team}, Running limit {running}, Stored limit {stored}.',
                  {
                    team: status.applied.developmentTeam || t('ios.ui.notSet', 'not set'),
                    running: status.applied.pool.maxBooted,
                    stored: status.applied.pool.maxDevices,
                  },
                )
              : t('ios.ui.activeConfigurationIsUnavailable', 'Active configuration is unavailable.')}
          </Text>
          <Button variant="outline" style={styles.control} onPress={onReload} disabled={blocked}>
            {conflict
              ? t('ios.ui.reviewCurrentSettings', 'Review current settings')
              : !status
                ? t('ios.ui.tryAgain', 'Try again')
                : t('ios.ui.refreshSettings', 'Refresh settings')}
          </Button>
        </View>

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.heading}>
            {t('ios.ui.developmentSigning', 'Development signing')}
          </Text>
          <Panel style={styles.card}>
            <Field
              label={t('ios.ui.appleDevelopmentTeamID', 'Apple Development Team ID')}
              detail={t(
                'ios.ui.usedToSignPoSPhysicalDevice',
                'Used to sign Po’s physical-device runner. Not an Apple account sign-in.',
              )}
              savedLine={
                teamChanged && savedDraft ? savedLabel(savedDraft.teamId || t('ios.ui.notSet', 'not set')) : undefined
              }
            >
              <Input
                accessibilityLabel={t('ios.ui.appleDevelopmentTeamID', 'Apple Development Team ID')}
                style={styles.literal}
                autoCapitalize="characters"
                value={draft.teamId}
                disabled={blocked}
                onChangeText={(value) => change('teamId', value)}
              />
            </Field>
          </Panel>
          <Text style={styles.dim}>
            {t(
              'ios.ui.signingHasNotBeenCheckedSavingA',
              'Signing has not been checked. Saving a Team ID does not check certificates, provisioning or build installation eligibility.',
            )}
          </Text>
        </View>

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.heading}>
            {t('ios.ui.physicalIPhones', 'Physical iPhones')}
          </Text>
          <Panel style={styles.card}>
            {status?.inventoryError ? <Text style={styles.dim}>{status.inventoryError}</Text> : null}
            {!status ? (
              <Text style={styles.dim}>
                {t(
                  'ios.ui.phoneInventoryIsUnavailableTryAgainTo',
                  'Phone inventory is unavailable. Try again to reconnect.',
                )}
              </Text>
            ) : null}
            {status && !status.inventoryError && !phones.length ? (
              <Text style={styles.dim}>
                {t('ios.ui.noPhysicalPhonesAreVisible', 'No physical phones are visible.')}
              </Text>
            ) : null}
            {phones.map((phone) => {
              const current = draft.availability[phone.udid] ?? 'available';
              const savedVal = savedDraft ? (savedDraft.availability[phone.udid] ?? 'available') : undefined;
              const phoneChanged = savedVal !== undefined && current !== savedVal;
              const phoneName = phone.name || phone.udid;
              return (
                <Field
                  key={phone.udid}
                  label={phoneName}
                  detail={`${phone.paired ? t('ios.ui.paired', 'Paired') : t('ios.ui.notPaired', 'Not paired')} · ${phone.connected ? t('ios.ui.reachable', 'Reachable') : t('ios.ui.offline', 'Offline')}${phone.leased ? t('ios.ui.inUse', ' · In use') : ''}`}
                  savedLine={
                    phoneChanged && savedVal
                      ? savedLabel(
                          savedVal === 'available'
                            ? t('ios.ui.availableToPo', 'Available to Po')
                            : t('ios.ui.excludedFromPo', 'Excluded from Po'),
                        )
                      : undefined
                  }
                >
                  <Button
                    variant="outline"
                    style={styles.control}
                    accessibilityRole="checkbox"
                    accessibilityLabel={t('ios.ui.phoneAvailable', 'Available to Po: {phone}', {
                      phone: phoneName,
                    })}
                    aria-checked={current === 'available'}
                    disabled={blocked}
                    onPress={() =>
                      change('availability', {
                        ...draft.availability,
                        [phone.udid]: current === 'available' ? 'excluded' : 'available',
                      })
                    }
                  >
                    {current === 'available'
                      ? t('ios.ui.availableToPo', 'Available to Po')
                      : t('ios.ui.excludedFromPo', 'Excluded from Po')}
                  </Button>
                </Field>
              );
            })}
          </Panel>
          <Text style={styles.dim}>
            {t(
              'ios.ui.everyAcquisitionStillAsksForHumanApproval',
              'Every acquisition still asks for human approval. Excluding a phone does not revoke an active lease. Phones are never erased.',
            )}
          </Text>
        </View>

        <View style={styles.section}>
          <Text accessibilityRole="header" style={styles.heading}>
            {t('ios.ui.simulatorPool', 'Simulator pool')}
          </Text>
          <Panel style={styles.card}>
            {simulatorFields.map((field) => {
              const fieldChanged =
                savedDraft !== undefined && !sameSetting(field.key, draft[field.key], savedDraft[field.key]);
              return (
                <Field
                  key={field.key}
                  label={field.label}
                  detail={field.detail}
                  savedLine={fieldChanged && savedDraft ? savedLabel(savedDraft[field.key]) : undefined}
                >
                  <Input
                    accessibilityLabel={field.label}
                    keyboardType="number-pad"
                    value={draft[field.key]}
                    disabled={blocked}
                    onChangeText={(value) => change(field.key, value)}
                  />
                </Field>
              );
            })}
            {(['model', 'runtime'] as const).map((key) => {
              const fieldLabel =
                key === 'model'
                  ? t('ios.ui.defaultModel', 'Default model')
                  : t('ios.ui.defaultRuntime', 'Default runtime');
              const display = choiceLabel(key, draft[key]);
              const choiceChanged = savedDraft !== undefined && !sameSetting(key, draft[key], savedDraft[key]);
              return (
                <Field
                  key={key}
                  label={fieldLabel}
                  detail={t('ios.ui.usedForTheNextSimulatorPoCreates', 'Used for the next simulator Po creates.')}
                  savedLine={choiceChanged && savedDraft ? savedLabel(choiceLabel(key, savedDraft[key])) : undefined}
                >
                  <DropdownMenu>
                    <DropdownMenuTrigger
                      variant="outline"
                      style={styles.control}
                      disabled={blocked}
                      accessibilityLabel={`${fieldLabel}, ${display}`}
                    >
                      {display}
                    </DropdownMenuTrigger>
                    <DropdownMenuContent>
                      <DropdownMenuRadioGroup
                        value={draft[key] || '__automatic__'}
                        onValueChange={(value) => change(key, value === '__automatic__' ? '' : value)}
                      >
                        <DropdownMenuRadioItem value="__automatic__">
                          {t('ios.ui.automatic', 'Automatic')}
                        </DropdownMenuRadioItem>
                        {draft[key] &&
                        !(key === 'model' ? models : runtimes).some((item) => item.identifier === draft[key]) ? (
                          <DropdownMenuRadioItem value={draft[key]}>
                            {draft[key]} {t('ios.ui.notDiscovered', '(not discovered)')}
                          </DropdownMenuRadioItem>
                        ) : null}
                        {(key === 'model' ? models : runtimes).map((item) => (
                          <DropdownMenuRadioItem
                            key={item.identifier}
                            value={item.identifier}
                            disabled={'isAvailable' in item && !item.isAvailable}
                          >
                            {item.name}
                          </DropdownMenuRadioItem>
                        ))}
                      </DropdownMenuRadioGroup>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </Field>
              );
            })}
          </Panel>
          <Text style={styles.dim}>
            {t(
              'ios.ui.onlyPoOwnedSimulatorsAreManagedYour',
              'Only Po-owned simulators are managed. Your personal simulators are left alone.',
            )}
            {status?.runtimeError
              ? ` ${status.runtimeError}`
              : !status
                ? ` ${t('ios.ui.modelAndRuntimeDiscoveryIsUnavailable', 'Model and runtime discovery is unavailable.')}`
                : ''}
          </Text>
          <Button
            variant="ghost"
            style={styles.control}
            aria-expanded={advanced}
            onPress={() => setAdvanced(!advanced)}
          >
            {advanced
              ? t('ios.ui.hideAdvancedPoolSettings', 'Hide advanced pool settings')
              : t('ios.ui.advancedPoolSettings', 'Advanced pool settings')}
          </Button>
          {advanced ? (
            <Panel style={styles.card}>
              {advancedFields.map((field) => {
                const fieldChanged =
                  savedDraft !== undefined && !sameSetting(field.key, draft[field.key], savedDraft[field.key]);
                return (
                  <Field
                    key={field.key}
                    label={field.label}
                    detail={field.detail}
                    savedLine={fieldChanged && savedDraft ? savedLabel(savedDraft[field.key]) : undefined}
                  >
                    <Input
                      accessibilityLabel={field.label}
                      keyboardType="number-pad"
                      value={draft[field.key]}
                      disabled={blocked}
                      onChangeText={(value) => change(field.key, value)}
                    />
                  </Field>
                );
              })}
            </Panel>
          ) : null}
        </View>
      </ScrollView>

      <View style={styles.footer}>
        <View style={styles.footerActions}>
          <Button
            variant="primary"
            style={styles.footerButton}
            disabled={blocked || !dirty || conflict}
            onPress={onSave}
          >
            {saving ? t('ios.ui.saving', 'Saving…') : t('ios.ui.saveChanges', 'Save changes')}
          </Button>
          <Button variant="ghost" style={styles.footerButton} disabled={blocked || !dirty} onPress={onDiscard}>
            {t('ios.ui.discardChanges', 'Discard changes')}
          </Button>
        </View>
        <Text style={styles.dim}>
          {t(
            'ios.ui.changesRequireAnIOSServiceRestartSaving',
            'Changes require an iOS service restart. Saving never restarts a service or interrupts an active lease.',
          )}
        </Text>
      </View>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create((theme) => ({
  phone: { flex: 1, backgroundColor: theme.colors.bg },
  page: { padding: theme.spacing(5), paddingBottom: theme.spacing(6), gap: theme.spacing(8) },
  section: { gap: theme.spacing(3) },
  card: { borderRadius: theme.borderRadius.lg },
  field: {
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
  },
  control: { minHeight: 44, alignSelf: 'stretch' },
  footer: {
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    borderTopWidth: 1,
    borderTopColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.bg,
  },
  footerActions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: theme.spacing(2),
  },
  footerButton: {
    minHeight: 44,
    flexGrow: 1,
  },
  literal: { fontFamily: fontOf(theme.fontFamily.mono) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xl'],
    lineHeight: theme.lineHeight['2xl'],
    fontWeight: '600',
    color: theme.colors.hi,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  label: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '500',
    color: theme.colors.hi,
  },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  noticeWarning: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.yellow,
  },
  noticeError: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
}));
