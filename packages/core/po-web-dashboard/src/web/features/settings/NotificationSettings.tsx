import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsTitle,
  Switch,
} from '@agimon-ai/po-web-components';
import { useEffect, useState } from 'react';

import {
  browserNotificationPermission,
  readPreferInAppNotices,
  requestBrowserNotificationPermission,
  writePreferInAppNotices,
  type BrowserNotificationPermissionStatus,
} from '../../lib/browserNotifications';

type Translate = ReturnType<typeof useT>;

function statusCopy(t: Translate, status: BrowserNotificationPermissionStatus): string {
  switch (status) {
    case 'granted':
      return t('webDashboard.settings.notifications.status.granted', 'Allowed in this browser.');
    case 'denied':
      return t(
        'webDashboard.settings.notifications.status.denied',
        "Blocked in this browser. Turn them on in your browser's site settings.",
      );
    case 'default':
      return t('webDashboard.settings.notifications.status.default', "This browser hasn't been asked yet.");
    case 'unsupported':
      return t('webDashboard.settings.notifications.status.unsupported', "This browser doesn't support notifications.");
    case 'request-error':
      return t(
        'webDashboard.settings.notifications.status.requestError',
        "The browser couldn't finish the request. Try again.",
      );
  }
}

/** Browser-owned notification permission and device-local active-window delivery preference. */
export function NotificationSettings() {
  const t = useT();
  const [status, setStatus] = useState<BrowserNotificationPermissionStatus>(browserNotificationPermission);
  const [requesting, setRequesting] = useState(false);
  const [preferInApp, setPreferInApp] = useState<boolean>(readPreferInAppNotices);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const refresh = () => setStatus(browserNotificationPermission());
    const onVisibility = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') refresh();
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  const allow = async (): Promise<void> => {
    if (requesting) return;
    setRequesting(true);
    try {
      setStatus(await requestBrowserNotificationPermission());
    } finally {
      setRequesting(false);
    }
  };

  const togglePreferInApp = (next: boolean): void => {
    setPreferInApp(next);
    writePreferInAppNotices(next);
  };

  return (
    <SettingsPage data-testid="notification-settings">
      <SettingsHeader>
        <SettingsTitle>{t('webDashboard.settings.notifications.title', 'Notifications')}</SettingsTitle>
        <SettingsDescription>
          {t(
            'webDashboard.settings.notifications.description',
            'Device-local browser alerts for this window. Host and workspace alert categories are configured below.',
          )}
        </SettingsDescription>
      </SettingsHeader>
      <SettingsCard>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>
              {t('webDashboard.settings.notifications.browser', 'Browser notifications')}
            </SettingsRowTitle>
            <SettingsRowDescription data-testid="notification-permission-status">
              {statusCopy(t, status)}
            </SettingsRowDescription>
          </SettingsRowText>
          {status === 'default' || status === 'request-error' ? (
            <Button
              size="sm"
              variant="outline"
              disabled={requesting}
              data-testid="browser-notification-request"
              onClick={() => void allow()}
            >
              {requesting
                ? t('webDashboard.settings.notifications.allowing', 'Asking…')
                : t('webDashboard.settings.notifications.allow', 'Allow')}
            </Button>
          ) : null}
        </SettingsRow>
        <SettingsRow>
          <SettingsRowText>
            <SettingsRowTitle>
              {t('webDashboard.settings.notifications.preferInApp', 'Prefer in-app notices while Po is active')}
            </SettingsRowTitle>
            <SettingsRowDescription data-testid="prefer-in-app-description">
              {t(
                'webDashboard.settings.notifications.preferInAppDescription',
                'Show an in-app Review toast instead of OS popups and suppress redundant phone pushes while you are using Po here.',
              )}
            </SettingsRowDescription>
          </SettingsRowText>
          <Switch
            checked={preferInApp}
            aria-label={t(
              'webDashboard.settings.notifications.preferInApp',
              'Prefer in-app notices while Po is active',
            )}
            data-testid="prefer-in-app-toggle"
            onCheckedChange={togglePreferInApp}
          />
        </SettingsRow>
      </SettingsCard>
    </SettingsPage>
  );
}
