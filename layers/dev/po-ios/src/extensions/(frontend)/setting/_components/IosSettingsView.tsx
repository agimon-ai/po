import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Checkbox,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  SettingsActions,
  SettingsCard,
  SettingsHeader,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { IosSettingsViewProps } from '../../../../types/iosSettings';
import { poolFields, sameSetting } from '../_lib/settingsModel';

function IosField({
  id,
  label,
  description,
  savedLine,
  changed,
  children,
}: {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  savedLine?: string;
  changed?: boolean;
  children: ReactNode;
}) {
  return (
    <SettingsRow changed={changed}>
      <SettingsRowText>
        <SettingsRowTitle>
          <label htmlFor={id}>{label}</label>
        </SettingsRowTitle>
        {description ? <SettingsRowDescription>{description}</SettingsRowDescription> : null}
        {savedLine ? <SettingsRowDescription>{savedLine}</SettingsRowDescription> : null}
      </SettingsRowText>
      <div data-slot="settings-field-control" className="w-full sm:w-72 [&>*]:w-full">
        {children}
      </div>
    </SettingsRow>
  );
}

export function IosSettingsView({
  children,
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
}: IosSettingsViewProps & { children?: ReactNode }) {
  const t = useT();
  const blocked = loading || saving;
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
  const noticeClass =
    notice?.tone === 'error' ? 'text-po-red' : notice?.tone === 'warning' ? 'text-po-yellow' : undefined;
  const teamChanged = savedDraft !== undefined && !sameSetting('teamId', draft.teamId, savedDraft.teamId);
  return (
    <SettingsPage aria-busy={loading || saving}>
      <SettingsHeader>
        {children}
        {notice?.text ? (
          <SettingsNote role="status" className={noticeClass}>
            {notice.text}
          </SettingsNote>
        ) : null}
        <SettingsNote>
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
        </SettingsNote>
        <Button variant="outline" className="self-start" onClick={onReload} disabled={blocked}>
          {conflict
            ? t('ios.ui.reviewCurrentSettings', 'Review current settings')
            : !status
              ? t('ios.ui.tryAgain', 'Try again')
              : t('ios.ui.refreshSettings', 'Refresh settings')}
        </Button>
      </SettingsHeader>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('ios.ui.developmentSigning', 'Development signing')}</SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsCard>
          <IosField
            id="ios-team-id"
            label={t('ios.ui.appleDevelopmentTeamID', 'Apple Development Team ID')}
            description={t(
              'ios.ui.usedToSignPoSPhysicalDevice',
              'Used to sign Po’s physical-device runner. Not an Apple account sign-in.',
            )}
            changed={teamChanged}
            savedLine={
              teamChanged && savedDraft ? savedLabel(savedDraft.teamId || t('ios.ui.notSet', 'not set')) : undefined
            }
          >
            <Input
              id="ios-team-id"
              className="font-mono"
              value={draft.teamId}
              disabled={blocked}
              onChange={(event) => change('teamId', event.target.value)}
              aria-describedby="ios-team-status"
            />
          </IosField>
        </SettingsCard>
        <SettingsNote id="ios-team-status">
          {t(
            'ios.ui.signingHasNotBeenCheckedSavingA',
            'Signing has not been checked. Saving a Team ID does not check certificates, provisioning or build installation eligibility.',
          )}
        </SettingsNote>
      </SettingsSection>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('ios.ui.physicalIPhones', 'Physical iPhones')}</SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsCard>
          {status?.inventoryError ? <SettingsNote>{status.inventoryError}</SettingsNote> : null}
          {!status ? (
            <SettingsNote>
              {t(
                'ios.ui.phoneInventoryIsUnavailableTryAgainTo',
                'Phone inventory is unavailable. Try again to reconnect.',
              )}
            </SettingsNote>
          ) : null}
          {status && !status.inventoryError && !phones.length ? (
            <SettingsNote>{t('ios.ui.noPhysicalPhonesAreVisible', 'No physical phones are visible.')}</SettingsNote>
          ) : null}
          {phones.map((phone) => {
            const current = draft.availability[phone.udid] ?? 'available';
            const savedVal = savedDraft ? (savedDraft.availability[phone.udid] ?? 'available') : undefined;
            const phoneChanged = savedVal !== undefined && current !== savedVal;
            const phoneName = phone.name || phone.udid;
            return (
              <SettingsRow key={phone.udid} changed={phoneChanged}>
                <SettingsRowText>
                  <SettingsRowTitle>{phoneName}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {phone.paired ? t('ios.ui.paired', 'Paired') : t('ios.ui.notPaired', 'Not paired')} ·{' '}
                    {phone.connected ? t('ios.ui.reachable', 'Reachable') : t('ios.ui.offline', 'Offline')}
                    {phone.leased ? t('ios.ui.inUse', ' · In use') : ''}
                  </SettingsRowDescription>
                  {phoneChanged && savedVal ? (
                    <SettingsRowDescription>
                      {savedLabel(
                        savedVal === 'available'
                          ? t('ios.ui.availableToPo', 'Available to Po')
                          : t('ios.ui.excludedFromPo', 'Excluded from Po'),
                      )}
                    </SettingsRowDescription>
                  ) : null}
                </SettingsRowText>
                <label
                  htmlFor={`ios-phone-${phone.udid}`}
                  className="inline-flex cursor-pointer items-center gap-2 text-sm text-po-text"
                >
                  <Checkbox
                    id={`ios-phone-${phone.udid}`}
                    aria-label={t('ios.ui.phoneAvailable', 'Available to Po: {phone}', { phone: phoneName })}
                    checked={current === 'available'}
                    disabled={blocked}
                    onCheckedChange={(checked) =>
                      change('availability', {
                        ...draft.availability,
                        [phone.udid]: checked === true ? 'available' : 'excluded',
                      })
                    }
                    aria-describedby="ios-physical-note"
                  />
                  <span>{t('ios.ui.availableToPo', 'Available to Po')}</span>
                </label>
              </SettingsRow>
            );
          })}
        </SettingsCard>
        <SettingsNote id="ios-physical-note">
          {t(
            'ios.ui.everyAcquisitionStillAsksForHumanApproval',
            'Every acquisition still asks for human approval. Excluding a phone does not revoke an active lease. Phones are never erased.',
          )}
        </SettingsNote>
      </SettingsSection>

      <SettingsSection>
        <SettingsSectionHeader>
          <SettingsSectionTitle>{t('ios.ui.simulatorPool', 'Simulator pool')}</SettingsSectionTitle>
        </SettingsSectionHeader>
        <SettingsCard>
          {simulatorFields.map((field) => {
            const fieldChanged =
              savedDraft !== undefined && !sameSetting(field.key, draft[field.key], savedDraft[field.key]);
            return (
              <IosField
                key={field.key}
                id={`ios-${field.key}`}
                label={field.label}
                description={field.detail}
                changed={fieldChanged}
                savedLine={fieldChanged && savedDraft ? savedLabel(savedDraft[field.key]) : undefined}
              >
                <Input
                  id={`ios-${field.key}`}
                  inputMode="numeric"
                  value={draft[field.key]}
                  disabled={blocked}
                  onChange={(event) => change(field.key, event.target.value)}
                />
              </IosField>
            );
          })}
          {(['model', 'runtime'] as const).map((key) => {
            const choiceChanged = savedDraft !== undefined && !sameSetting(key, draft[key], savedDraft[key]);
            return (
              <IosField
                key={key}
                id={`ios-${key}`}
                label={
                  key === 'model'
                    ? t('ios.ui.defaultModel', 'Default model')
                    : t('ios.ui.defaultRuntime', 'Default runtime')
                }
                description={t('ios.ui.usedForTheNextSimulatorPoCreates', 'Used for the next simulator Po creates.')}
                changed={choiceChanged}
                savedLine={choiceChanged && savedDraft ? savedLabel(choiceLabel(key, savedDraft[key])) : undefined}
              >
                <Select
                  value={draft[key] || '__automatic__'}
                  disabled={blocked}
                  onValueChange={(value) => change(key, value === '__automatic__' ? '' : value)}
                >
                  <SelectTrigger id={`ios-${key}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="__automatic__">{t('ios.ui.automatic', 'Automatic')}</SelectItem>
                    {draft[key] &&
                    !(key === 'model' ? models : runtimes).some((item) => item.identifier === draft[key]) ? (
                      <SelectItem value={draft[key]}>
                        {draft[key]} {t('ios.ui.notDiscovered', '(not discovered)')}
                      </SelectItem>
                    ) : null}
                    {(key === 'model' ? models : runtimes).map((item) => (
                      <SelectItem
                        key={item.identifier}
                        value={item.identifier}
                        disabled={'isAvailable' in item && !item.isAvailable}
                      >
                        {item.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </IosField>
            );
          })}
        </SettingsCard>
        <SettingsNote>
          {t(
            'ios.ui.onlyPoOwnedSimulatorsAreManagedYour',
            'Only Po-owned simulators are managed. Your personal simulators are left alone.',
          )}
          {status?.runtimeError
            ? ` ${status.runtimeError}`
            : !status
              ? ` ${t('ios.ui.modelAndRuntimeDiscoveryIsUnavailable', 'Model and runtime discovery is unavailable.')}`
              : ''}
        </SettingsNote>
        <details className="group">
          <summary className="cursor-pointer rounded py-2 text-base font-medium text-po-dim outline-none focus-visible:ring-2 focus-visible:ring-po-green">
            {t('ios.ui.advancedPoolSettings', 'Advanced pool settings')}
          </summary>
          <SettingsCard className="mt-3">
            {advancedFields.map((field) => {
              const fieldChanged =
                savedDraft !== undefined && !sameSetting(field.key, draft[field.key], savedDraft[field.key]);
              return (
                <IosField
                  key={field.key}
                  id={`ios-${field.key}`}
                  label={field.label}
                  description={field.detail}
                  changed={fieldChanged}
                  savedLine={fieldChanged && savedDraft ? savedLabel(savedDraft[field.key]) : undefined}
                >
                  <Input
                    id={`ios-${field.key}`}
                    inputMode="numeric"
                    value={draft[field.key]}
                    disabled={blocked}
                    onChange={(event) => change(field.key, event.target.value)}
                  />
                </IosField>
              );
            })}
          </SettingsCard>
        </details>
      </SettingsSection>

      <div className="sticky bottom-0 flex flex-col gap-3 border-t border-po-border-soft bg-po-bg py-3">
        <SettingsActions>
          <Button variant="primary" disabled={blocked || !dirty || conflict} onClick={onSave}>
            {saving ? t('ios.ui.saving', 'Saving…') : t('ios.ui.saveChanges', 'Save changes')}
          </Button>
          <Button variant="ghost" disabled={blocked || !dirty} onClick={onDiscard}>
            {t('ios.ui.discardChanges', 'Discard changes')}
          </Button>
        </SettingsActions>
        <SettingsNote>
          {t(
            'ios.ui.changesRequireAnIOSServiceRestartSaving',
            'Changes require an iOS service restart. Saving never restarts a service or interrupts an active lease.',
          )}
        </SettingsNote>
      </div>
    </SettingsPage>
  );
}
