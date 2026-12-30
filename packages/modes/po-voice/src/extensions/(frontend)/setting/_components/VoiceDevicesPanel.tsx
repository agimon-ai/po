import { type SettingsPanelProps, useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  RadioGroup,
  RadioGroupCard,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsNote,
} from '@agimon-ai/po-web-components';

import { useVoiceHandoff } from '../../../workspaces/sessions/(frontend)/_lib/useVoiceHandoff';
import type { VoiceHandoff } from '../../../workspaces/sessions/(frontend)/_lib/voiceHandoff';

export function VoiceDevicesPanel({ activeSessionId, listSessions }: SettingsPanelProps) {
  const handoff = useVoiceHandoff(activeSessionId ?? null, !!activeSessionId);
  const t = useT();
  if (
    !activeSessionId ||
    !handoff.sourceSessionId ||
    !listSessions?.().some((session) => session.id === handoff.sourceSessionId)
  )
    return (
      <SettingsNote>
        {t('voice.ui.chooseSessionFirst', 'Open a session with Voice on this host to choose a device.')}
      </SettingsNote>
    );
  return <VoiceDeviceSelector handoff={handoff} />;
}

export function VoiceDeviceSelector({
  handoff,
}: {
  handoff: Pick<VoiceHandoff, 'devices' | 'selected' | 'select' | 'localDeviceId' | 'pending' | 'error' | 'transfer'>;
}) {
  const t = useT();
  const { devices, selected, select, localDeviceId, pending, error } = handoff;
  return (
    <SettingsSection>
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('voice.ui.authorizedDevices', 'Authorized devices')}</SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'voice.ui.chooseVoiceDestination',
            'Choose a destination for Voice. Selecting a device won’t move an active session.',
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <RadioGroup
        aria-label={t('voice.ui.voiceDestination', 'Voice destination')}
        value={selected?.registrationId ?? ''}
        disabled={pending || !!handoff.transfer}
        onValueChange={(id) => {
          const device = devices.find((item) => item.registrationId === id);
          if (device) select(device);
        }}
        className="grid grid-cols-1 gap-3"
      >
        {devices.map((device) => (
          <RadioGroupCard
            key={device.registrationId}
            value={device.registrationId}
            className="flex items-center justify-between p-4"
          >
            <span className="flex flex-col gap-1">
              <span className="text-base font-semibold text-po-hi">{device.label}</span>
              <span className="text-sm text-po-dim">
                {device.logicalDeviceId === localDeviceId
                  ? t('voice.ui.thisDevice', 'This device')
                  : t('voice.ui.online', 'Online')}
              </span>
            </span>
            {selected?.registrationId === device.registrationId ? (
              <Badge>{t('voice.ui.selected', 'Selected')}</Badge>
            ) : null}
          </RadioGroupCard>
        ))}
      </RadioGroup>
      <SettingsNote>
        {error
          ? t('voice.ui.devicesUnavailable', 'Unable to load authorized devices.')
          : !devices.length
            ? t('voice.ui.noDevices', 'No authorized devices available.')
            : t('voice.ui.destination', 'Destination: {device}', {
                device: selected?.label ?? t('voice.ui.notSelected', 'Not selected'),
              })}
      </SettingsNote>
    </SettingsSection>
  );
}
