import { t } from '@agimon-ai/po-core/native';
import { CtaCard } from '@agimon-ai/po-native-components';

/** Home ask while this phone cannot alert the person. A blocked phone can only be changed in system settings. */
export function NotificationAsk({
  blocked,
  busy = false,
  notice,
  onEnable,
  onDismiss,
}: {
  blocked: boolean;
  busy?: boolean;
  notice?: string;
  onEnable: () => void;
  onDismiss: () => void;
}) {
  return (
    <CtaCard
      title={t('native.home.notifications.title', 'Hear when Po needs you')}
      description={
        blocked
          ? t(
              'native.home.notifications.blocked',
              'Notifications are off for Po. Turn them on in Settings to hear about approvals and questions when Po is closed.',
            )
          : t(
              'native.home.notifications.detail',
              'Turn on notifications to hear about approvals and questions when Po is closed.',
            )
      }
      action={
        blocked
          ? t('native.settings.notifications.openSettings', 'Open Settings')
          : t('native.home.notifications.enable', 'Turn on notifications')
      }
      loading={busy}
      notice={notice}
      onAction={onEnable}
      dismissLabel={t('native.home.notifications.notNow', 'Not now')}
      onDismiss={onDismiss}
    />
  );
}
