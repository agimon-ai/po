import type { SettingsSectionContribution } from '@agimon-ai/po-core/web';

export function createNotificationSettingsSection(
  t: (key: string, fallback: string) => string,
): SettingsSectionContribution {
  return {
    id: 'notifications',
    get label() {
      return t('notification.ui.notifications', 'notifications');
    },
    get detail() {
      return t(
        'notification.ui.howPoTellsYouASessionStopped',
        'Choose which alert categories interrupt you. Muting hides alerts only; cards, badges, and transcript history stay available.',
      );
    },
    fields: [
      {
        id: 'alerts-approvals',
        get label() {
          return t('notification.ui.alertsApprovals', 'approvals');
        },
        kind: 'toggle',
        keyPath: ['notifications', 'alerts', 'approvals'],
        get detail() {
          return t(
            'notification.ui.alertsApprovalsDetail',
            'Interrupt when an approval card needs a decision. Defaults to on. Takes effect on the next alert.',
          );
        },
      },
      {
        id: 'alerts-input',
        get label() {
          return t('notification.ui.alertsInput', 'questions & input');
        },
        kind: 'toggle',
        keyPath: ['notifications', 'alerts', 'input'],
        get detail() {
          return t(
            'notification.ui.alertsInputDetail',
            'Interrupt when an agent asks a question or opens a live dialog. Defaults to on. Takes effect on the next alert.',
          );
        },
      },
      {
        id: 'alerts-finished',
        get label() {
          return t('notification.ui.alertsFinished', 'run finished');
        },
        kind: 'toggle',
        keyPath: ['notifications', 'alerts', 'finished'],
        get detail() {
          return t(
            'notification.ui.alertsFinishedDetail',
            'Interrupt when a top-level run finishes without waiting for input. Defaults to off. Takes effect on the next alert.',
          );
        },
      },
      {
        id: 'idle-check',
        get label() {
          return t('notification.ui.tellQuestionsFromFinishedWork', 'Check if a stopped session needs you');
        },
        kind: 'toggle',
        keyPath: ['notifications', 'idleCheck'],
        get detail() {
          return t(
            'notification.ui.idleCheckDetail',
            'When a session stops, one short model check decides whether it finished or is waiting for you, and sends "needs your input" instead of "finished" when it waits. Uses a small amount of the idle check model. Running sessions pick it up when they restart.',
          );
        },
      },
      {
        id: 'idle-check-model',
        get label() {
          return t('notification.ui.idleCheckModel', 'idle check model');
        },
        kind: 'model',
        keyPath: ['notifications', 'idleCheckModel'],
        thinkingKeyPath: ['notifications', 'idleCheckThinking'],
        defaultTier: 'fast',
        get detail() {
          return t('notification.ui.idleCheckModelDetail', 'model that decides finished or waiting.');
        },
      },
      {
        id: 'idle-check-delay',
        get label() {
          return t('notification.ui.idleCheckDelaySeconds', 'wait before checking (seconds)');
        },
        kind: 'number',
        keyPath: ['notifications', 'idleCheckDelaySeconds'],
        get detail() {
          return t(
            'notification.ui.idleCheckDelaySecondsDetail',
            'How long a session must stay quiet before the idle check runs. Defaults to 180 (3 minutes). Running sessions pick it up when they restart.',
          );
        },
        get placeholder() {
          return '180';
        },
      },
      {
        id: 'idle-card',
        get label() {
          return t('notification.ui.idleCard', 'raise feedback cards');
        },
        kind: 'toggle',
        keyPath: ['notifications', 'idleCard'],
        get detail() {
          return t(
            'notification.ui.idleCardDetail',
            'When the idle check finds a session waiting for you, it also saves the open questions as a card you can answer on Home and Activity. Needs the idle check on. Running sessions pick it up when they restart.',
          );
        },
      },
    ],
  };
}
