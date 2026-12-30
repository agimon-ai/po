import type { NotificationsAlertsConfig } from '@agimon-ai/po-config';
import type { PoNotificationAlertCategory } from '@agimon-ai/po-core/notification';

export interface AttentionState {
  agentRunning: boolean;
  askUserBlocked: boolean;
}

export interface ShellSurface {
  hasUI: boolean;
  mode?: string;
}

export interface ResolvedNotificationAlerts {
  readonly approvals: boolean;
  readonly input: boolean;
  readonly finished: boolean;
}

export type NotificationDeliveryDecision = 'suppress' | 'in-app' | 'external';

export interface NotificationDeliveryInput {
  readonly category: PoNotificationAlertCategory;
  readonly alerts?: NotificationsAlertsConfig;
  readonly targetVisible: boolean;
  readonly appActive: boolean;
  readonly preferInApp: boolean;
}
