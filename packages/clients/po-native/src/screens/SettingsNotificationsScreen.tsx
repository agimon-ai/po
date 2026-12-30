import { t } from '@agimon-ai/po-core/native';
import { Button, MessageIcon, MonitorIcon } from '@agimon-ai/po-native-components';
import { Linking } from 'react-native';

import { SwitchRow } from './SettingsFields';
import { Group, NavRow, Row, SectionPage } from './SettingsScreen';

export type NativeNotificationPermissionState = 'requestable' | 'denied' | 'granted';

export interface NotificationHostEntry {
  readonly id: string;
  readonly label: string;
  readonly online: boolean;
  /** Whether this phone is currently enrolled for push on this paired computer. */
  readonly enrolled: boolean;
}

export interface SettingsNotificationsScreenProps {
  readonly permission: NativeNotificationPermissionState;
  readonly preferInApp: boolean;
  readonly onChangePreferInApp: (enabled: boolean) => void;
  /** Called when permission is `'requestable'` (`canAskAgain` is true). */
  readonly onRequestPermission?: () => void;
  /** Called when permission is `'granted'` and a reachable host is not yet enrolled. */
  readonly onRetryEnroll?: (hostId: string) => void;
  readonly busy?: boolean;
  /** Paired computers; empty or omitted when phone-only (0 paired computers). */
  readonly hosts?: readonly NotificationHostEntry[];
  /** Opens that computer's contributed Notifications settings (`notifications.alerts.*` + Idle check). */
  readonly onOpenHostDefaults?: (hostId: string) => void;
}

/**
 * Device-local notification settings for this phone, plus links to each paired computer's
 * host-wide contributed Notifications settings.
 */
export function SettingsNotificationsScreen({
  permission,
  preferInApp,
  onChangePreferInApp,
  onRequestPermission,
  onRetryEnroll,
  busy = false,
  hosts = [],
  onOpenHostDefaults,
}: SettingsNotificationsScreenProps) {
  const permissionTitle =
    permission === 'granted'
      ? t('native.settings.notifications.osAllowed', 'OS notifications allowed')
      : permission === 'denied'
        ? t('native.settings.notifications.osDenied', 'OS notifications blocked')
        : t('native.settings.notifications.osNotAsked', 'OS notifications not enabled yet');

  const permissionDescription =
    permission === 'granted'
      ? t('native.settings.notifications.osAllowedDesc', 'This phone can receive lock-screen alerts when Po is closed.')
      : permission === 'denied'
        ? t(
            'native.settings.notifications.osDeniedDesc',
            'Notifications are turned off in system settings. In-app banners still work while Po is open.',
          )
        : t(
            'native.settings.notifications.osNotAskedDesc',
            'Turn on push notifications to hear about waiting approvals when Po is closed.',
          );

  const unenrolledHosts = permission === 'granted' ? hosts.filter((host) => !host.enrolled) : [];

  return (
    <SectionPage
      lede={t(
        'native.settings.notifications.lede',
        'Control how this phone alerts you. Alert categories are configured per paired computer below.',
      )}
    >
      <Group label={t('native.settings.notifications.thisPhone', 'This phone (device-local)')}>
        <Row
          leading={<MessageIcon size={18} color="dim" />}
          title={permissionTitle}
          description={permissionDescription}
        >
          {permission === 'requestable' ? (
            <Button size="sm" variant="primary" disabled={busy} onPress={() => onRequestPermission?.()}>
              {t('native.settings.notifications.enablePush', 'Enable push notifications')}
            </Button>
          ) : permission === 'denied' ? (
            <Button size="sm" variant="outline" onPress={() => void Linking.openSettings()}>
              {t('native.settings.notifications.openSettings', 'Open Settings')}
            </Button>
          ) : null}
        </Row>
        {unenrolledHosts.map((host) => (
          <Row
            key={`enroll:${host.id}`}
            leading={<MonitorIcon size={18} color="dim" />}
            title={t('native.settings.notifications.notEnrolled', '{name} · Not enrolled', { name: host.label })}
            description={
              host.online
                ? t(
                    'native.settings.notifications.notEnrolledDesc',
                    'Push permission is allowed, but this phone is not enrolled on this computer yet.',
                  )
                : t('native.settings.notifications.offlineEnrollDesc', 'Offline · reconnect to enroll this phone.')
            }
          >
            <Button
              size="sm"
              variant="outline"
              disabled={!host.online || busy}
              onPress={() => onRetryEnroll?.(host.id)}
            >
              {host.online
                ? t('native.settings.notifications.retryEnroll', 'Retry enroll')
                : t('native.settings.computer.offline', 'Offline')}
            </Button>
          </Row>
        ))}
        <SwitchRow
          title={t('native.settings.notifications.inAppBanner', 'In-app banner while Po is open')}
          description={t(
            'native.settings.notifications.inAppBannerDesc',
            'Show live in-app Review banners instead of OS popups while Po is open. Works even if OS push is blocked.',
          )}
          value={preferInApp}
          onValueChange={onChangePreferInApp}
          last
        />
      </Group>

      {hosts.length > 0 ? (
        <Group
          label={t('native.settings.notifications.hostDefaultsGroup', 'Host alert defaults (all devices)')}
          hint={t(
            'native.settings.notifications.hostDefaultsHint',
            'Changes apply to every device paired with that computer. Muting hides alerts only, never cards or history.',
          )}
        >
          {hosts.map((host, index) =>
            host.online ? (
              <NavRow
                key={host.id}
                Icon={MonitorIcon}
                title={t('native.settings.notifications.hostDefaultsRow', 'Host alert defaults · {name}', {
                  name: host.label,
                })}
                value={
                  host.enrolled
                    ? t('native.settings.notifications.enrolled', 'Enrolled')
                    : t('native.settings.notifications.notEnrolledShort', 'Not enrolled')
                }
                onPress={() => onOpenHostDefaults?.(host.id)}
                last={index === hosts.length - 1}
              />
            ) : (
              <Row
                key={host.id}
                leading={<MonitorIcon size={18} color="dim" />}
                title={t('native.settings.notifications.hostDefaultsRow', 'Host alert defaults · {name}', {
                  name: host.label,
                })}
                description={t(
                  'native.settings.notifications.offlineHostDefaults',
                  'Offline · reconnect to edit host defaults',
                )}
                last={index === hosts.length - 1}
              />
            ),
          )}
        </Group>
      ) : null}
    </SectionPage>
  );
}
