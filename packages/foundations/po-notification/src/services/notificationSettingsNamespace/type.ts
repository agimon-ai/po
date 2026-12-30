import type { NotificationSettings } from '../notificationSettings';
import type { NotificationAlertSettingsKey, NotificationSettingsOptions } from '../notificationSettings/type';

export type NotificationSettingsTranslate = (
  key: string,
  fallback: string,
  vars?: Readonly<Record<string, string | number>>,
) => string;

type NotificationSettingHandle = Pick<NotificationSettings, 'snapshot' | 'set' | 'approvalDetails'>;

export interface NotificationSettingsNamespaceOptions {
  readonly invocation: NotificationSettingsOptions['invocation'];
  readonly sessionId: string;
  readonly settings: Readonly<{
    idleCheck: NotificationSettingHandle;
    idleCard: NotificationSettingHandle;
    alerts?: Readonly<Record<NotificationAlertSettingsKey, NotificationSettingHandle>>;
  }>;
  /** Throws once Help mode closes or the session ends. */
  readonly assertAvailable: () => void;
  readonly translate?: NotificationSettingsTranslate;
}
