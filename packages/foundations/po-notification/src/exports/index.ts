export { createMainThreadTitleController, createWorkerTitleController } from '../services/shellTitleController';
export { sendSystemNotification } from '../services/systemNotification';
export { createNativePushSender } from '../services/nativePushSender';
export { decideSessionFinished, SESSION_FINISHED_COOLDOWN_MS } from '../services/completion';
export type { SessionFinishedDecision } from '../services/completion/type';
export {
  askUserPromptBody,
  DEFAULT_NOTIFICATION_ALERTS,
  decideNotificationDelivery,
  resolveNotificationAlerts,
  type AttentionState,
  type NotificationDeliveryDecision,
  type NotificationDeliveryInput,
  type ResolvedNotificationAlerts,
  type ShellSurface,
  supportsShellTitle,
  warrantsAttentionNotification,
  warrantsSettledNotification,
} from '../services/notificationPolicy';
export {
  attentionNotification,
  externalAlertNotification,
  notificationBody,
  type NotificationTranslate,
  promptTitle,
  settledNotification,
  shellTabTitle,
  type ShellTabTitleInput,
} from '../services/notificationText';
export type {
  DesktopNotification,
  NotificationExtensionOptions,
  ShellTitleAction,
  ShellTitleCommand,
  ShellTitleController,
  WriteTitle,
} from '../types/notifications';
