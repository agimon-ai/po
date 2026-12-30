import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Input,
  Label,
  SettingsField,
  SettingsPage,
  SettingsHeader,
  SettingsTitle,
  SettingsDescription,
  SettingsCard,
  SettingsRow,
  SettingsRowText,
  SettingsRowTitle,
  SettingsRowDescription,
  SettingsSection,
  SettingsSectionTitle,
  SettingsNote,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@agimon-ai/po-web-components';
import { deviceCategories } from '@agimon-ai/po-web-components/text';
import { useState } from 'react';

export interface ClientDeviceRow {
  deviceId: string;
  deviceName: string;
  description: string;
}

export interface ClientDevicesViewProps {
  hostLabel: string;
  isSignedInWorkerOrigin?: boolean;
  deviceId?: string;
  defaultName: string;
  name: string;
  onNameChange: (name: string) => void;
  devices: readonly ClientDeviceRow[];
  /** Devices not seen recently, folded under a toggle. */
  olderDevices?: readonly ClientDeviceRow[];
  status: 'loading' | 'ready' | 'error';
  editing?: ClientDeviceRow;
  renameName: string;
  onRenameNameChange: (name: string) => void;
  onRename: (device: ClientDeviceRow) => void;
  onCancel: () => void;
  onSave: () => void;
  onSaveRename: () => void;
  pending?: boolean;
  error?: string;
  renameError?: string;
  onRetry?: () => void;
}

function invalidName(name: string): boolean {
  return !name.trim() || Array.from(name.trim()).length > 64;
}

/** The approved device directory composition. Infrastructure stays in the container. */
export function ClientDevicesView(props: ClientDevicesViewProps) {
  const t = useT();
  const invalid = invalidName(props.name);
  const renameInvalid = invalidName(props.renameName);
  const [showOlder, setShowOlder] = useState(false);
  const older = props.olderDevices ?? [];
  const shown = showOlder ? [...props.devices, ...older] : props.devices;
  return (
    <SettingsPage>
      <SettingsHeader>
        <SettingsTitle>{deviceCategories(undefined, t).names.title}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.devices.description',
            'Names help you recognise where voice is active. This list belongs to {host}.',
            {
              host: props.hostLabel,
            },
          )}{' '}
          {deviceCategories(undefined, t).names.impact}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsSection>
        <SettingsSectionTitle>{t('webDashboard.settings.devices.thisDevice', 'This device')}</SettingsSectionTitle>
        <SettingsCard>
          <div className="flex flex-col gap-3 p-4">
            <SettingsField id="device-name" label={t('webDashboard.settings.devices.name', 'Device name')}>
              <Input
                id="device-name"
                value={props.name}
                onChange={(event) => props.onNameChange(event.target.value)}
                aria-describedby="name-help"
                aria-invalid={invalid}
                disabled={props.pending}
              />
            </SettingsField>
            <SettingsNote id="name-help">
              {t('webDashboard.settings.devices.nameHelp', 'Default: {name}. Use 1 to 64 characters.', {
                name: props.defaultName,
              })}
            </SettingsNote>
            {invalid ? (
              <p role="alert" className="text-sm text-po-red">
                {t('webDashboard.settings.devices.nameInvalid', 'Enter a name from 1 to 64 characters.')}
              </p>
            ) : null}
            {props.error ? (
              <p role="alert" className="text-sm text-po-red">
                {props.error}
              </p>
            ) : null}
            <div>
              <Button disabled={!!props.editing || invalid || props.pending || !props.deviceId} onClick={props.onSave}>
                {t('webDashboard.settings.devices.saveName', 'Save name')}
              </Button>
            </div>
          </div>
        </SettingsCard>
      </SettingsSection>
      <SettingsSection>
        <SettingsSectionTitle>
          {t('webDashboard.settings.devices.onHost', 'Devices on {host}', { host: props.hostLabel })}
        </SettingsSectionTitle>
        <SettingsNote>
          {props.isSignedInWorkerOrigin
            ? t(
                'webDashboard.settings.devices.cloudNote',
                'Names are labels, not permission to access your org. Last seen does not confirm a live connection.',
              )
            : t(
                'webDashboard.settings.devices.note',
                'Names are labels, not permission to access this computer. Last seen does not confirm a live connection.',
              )}
        </SettingsNote>
        {props.status === 'loading' ? (
          <SettingsNote role="status">{t('webDashboard.settings.devices.loading', 'Loading devices…')}</SettingsNote>
        ) : props.status === 'error' ? (
          <SettingsNote>
            <Button variant="ghost" onClick={props.onRetry}>
              {t('webDashboard.settings.devices.retry', 'Try again')}
            </Button>
          </SettingsNote>
        ) : shown.length === 0 && older.length === 0 ? (
          <SettingsNote>{t('webDashboard.settings.devices.empty', 'No devices have been recorded yet.')}</SettingsNote>
        ) : (
          <>
            {shown.length > 0 ? (
              <SettingsCard>
                {shown.map((device) => (
                  <SettingsRow key={device.deviceId}>
                    <SettingsRowText>
                      <SettingsRowTitle className="first-letter:normal-case">
                        {device.deviceName}
                        {device.deviceId === props.deviceId
                          ? ` · ${t('webDashboard.settings.devices.thisDevice', 'This device')}`
                          : ''}
                      </SettingsRowTitle>
                      <SettingsRowDescription className="first-letter:normal-case">
                        {device.description}
                      </SettingsRowDescription>
                    </SettingsRowText>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          aria-label={t('webDashboard.settings.devices.actions', 'Actions for {name}', {
                            name: device.deviceName,
                          })}
                          disabled={props.pending}
                        >
                          •••
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent>
                        <DropdownMenuItem onSelect={() => props.onRename(device)}>
                          {t('webDashboard.settings.devices.rename', 'Rename')}
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </SettingsRow>
                ))}
              </SettingsCard>
            ) : null}
            {older.length > 0 ? (
              <div>
                <Button variant="ghost" size="sm" aria-expanded={showOlder} onClick={() => setShowOlder(!showOlder)}>
                  {showOlder
                    ? t('webDashboard.settings.devices.hideOlder', 'Hide older devices')
                    : older.length === 1
                      ? t(
                          'webDashboard.settings.devices.showOlderOne',
                          'Show {count} older device (not seen for 3 days)',
                          { count: older.length },
                        )
                      : t(
                          'webDashboard.settings.devices.showOlderMany',
                          'Show {count} older devices (not seen for 3 days)',
                          {
                            count: older.length,
                          },
                        )}
                </Button>
              </div>
            ) : null}
          </>
        )}
      </SettingsSection>
      {props.editing ? (
        <SettingsSection>
          <SettingsSectionTitle>
            {t('webDashboard.settings.devices.renameTitle', 'Rename {name}', { name: props.editing.deviceName })}
          </SettingsSectionTitle>
          <SettingsCard>
            <div className="flex flex-col gap-3 p-4">
              <Label htmlFor="other-name">{t('webDashboard.settings.devices.name', 'Device name')}</Label>
              <Input
                id="other-name"
                value={props.renameName}
                onChange={(event) => props.onRenameNameChange(event.target.value)}
                aria-describedby="rename-result"
                aria-invalid={renameInvalid}
                disabled={props.pending}
              />
              {props.renameError ? (
                <p id="rename-result" role="alert" className="text-sm text-po-red">
                  {props.renameError}
                </p>
              ) : (
                <p id="rename-result" className="text-sm text-po-dim">
                  {t(
                    'webDashboard.settings.devices.renameHelp',
                    'Changes the name recorded on {host}, even while this device is offline.',
                    {
                      host: props.hostLabel,
                    },
                  )}
                </p>
              )}
              <div className="flex gap-2">
                <Button disabled={renameInvalid || props.pending} onClick={props.onSaveRename}>
                  {t('webDashboard.settings.devices.saveName', 'Save name')}
                </Button>
                <Button variant="ghost" disabled={props.pending} onClick={props.onCancel}>
                  {t('webDashboard.settings.devices.cancel', 'Cancel')}
                </Button>
              </div>
            </div>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </SettingsPage>
  );
}
