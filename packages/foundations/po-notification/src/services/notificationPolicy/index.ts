import type { NotificationsAlertsConfig } from '@agimon-ai/po-config';

import type {
  AttentionState,
  NotificationDeliveryDecision,
  NotificationDeliveryInput,
  ResolvedNotificationAlerts,
  ShellSurface,
} from './type';

export type {
  AttentionState,
  NotificationDeliveryDecision,
  NotificationDeliveryInput,
  ResolvedNotificationAlerts,
  ShellSurface,
};

const DEFAULT_ASK_USER_BODY = 'The agent is waiting for your feedback.';
const RPC_MODE = 'rpc';

export const DEFAULT_NOTIFICATION_ALERTS: ResolvedNotificationAlerts = Object.freeze({
  approvals: true,
  input: true,
  finished: false,
});

/** Resolves host/workspace alert category flags with defaults `{ approvals: true, input: true, finished: false }`. */
export function resolveNotificationAlerts(alerts?: NotificationsAlertsConfig): ResolvedNotificationAlerts {
  return {
    approvals: alerts?.approvals ?? DEFAULT_NOTIFICATION_ALERTS.approvals,
    input: alerts?.input ?? DEFAULT_NOTIFICATION_ALERTS.input,
    finished: alerts?.finished ?? DEFAULT_NOTIFICATION_ALERTS.finished,
  };
}

/**
 * Decides whether a classified event should be suppressed, shown in-app, or sent externally.
 * Muting silences interruptions only; durable cards, badges, and transcript history remain unaffected.
 */
export function decideNotificationDelivery(input: NotificationDeliveryInput): NotificationDeliveryDecision {
  if (input.category === 'none') return 'suppress';
  const effective = resolveNotificationAlerts(input.alerts);
  if (!effective[input.category]) return 'suppress';
  if (input.targetVisible) return 'suppress';
  if (input.appActive && input.preferInApp) return 'in-app';
  return 'external';
}

/**
 * A dialog is worth interrupting the user for only while the agent holds the turn.
 *
 * Outside a run the user opened the dialog themselves and is already looking at
 * it. An ask-user prompt is announced by its own event, so the dialog it then
 * opens must stay silent or the same question notifies twice.
 */
export function warrantsAttentionNotification({ agentRunning, askUserBlocked }: AttentionState): boolean {
  return agentRunning && !askUserBlocked;
}

/** A queued follow-up means the agent keeps working, so the run has not stopped for the user. */
export function warrantsSettledNotification(hasPendingMessages: boolean): boolean {
  return !hasPendingMessages;
}

/** Terminal title escapes only mean something on an attached terminal; RPC output stays clean. */
export function supportsShellTitle({ hasUI, mode }: ShellSurface): boolean {
  return hasUI && mode !== RPC_MODE;
}

/** The question an ask-user prompt is blocking on, or a stand-in when it asked none. */
export function askUserPromptBody(questions: readonly { question: string }[]): string {
  return questions[0]?.question ?? DEFAULT_ASK_USER_BODY;
}
