import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { formatMessage } from '@agimon-ai/po-core/locale';
import { Effect } from 'effect';

import {
  type LayerReads,
  runSettings,
  NOTIFICATION_ALERT_SETTINGS_KEYS,
  parseNotificationSettingsEdit,
} from '../notificationSettings';
import type { NotificationAlertSettingsKey, NotificationSettingsKey } from '../notificationSettings/type';
import type { NotificationSettingsNamespaceOptions, NotificationSettingsTranslate } from './type';

const DECLARATIONS = `type NotificationSettingsKey = 'idleCheck' | 'idleCard' | 'alerts.approvals' | 'alerts.input' | 'alerts.finished';
interface NotificationSettingsFile {
  path: string;
  /** Absent when this file leaves the setting unset. */
  value?: boolean;
  error?: string;
}
interface NotificationSettingsView {
  host: NotificationSettingsFile;
  workspace?: NotificationSettingsFile;
  /** What the files say now: workspace, then host, then default. */
  saved: boolean;
  /** What this session uses. */
  active: boolean;
  /** true after a hand edit or Settings page save: call reload(). */
  reloadNeeded: boolean;
}
interface NotificationSettingsWriteResult {
  scope: 'host' | 'workspace';
  path: string;
  key: NotificationSettingsKey;
  value: boolean | null;
  /** What this session uses after the write. */
  active: boolean;
}
interface NotificationSettingsSnapshot {
  idleCheck: NotificationSettingsView;
  idleCard: NotificationSettingsView;
  alerts?: {
    approvals: NotificationSettingsView;
    input: NotificationSettingsView;
    finished: NotificationSettingsView;
  };
}
declare const notificationSettings: {
  /** Per key: saved host and workspace values, the value this session uses, and whether a reload is needed. */
  read(): Promise<NotificationSettingsSnapshot>;
  /** Write exactly one of idleCheck, idleCard, or one alerts.{approvals,input,finished} key; null removes the value so the next layer applies. Asks the person. */
  set(
    input: { scope: 'host' | 'workspace' } & (
      | { idleCheck: boolean | null }
      | { idleCard: boolean | null }
      | { alerts: { approvals?: boolean | null; input?: boolean | null; finished?: boolean | null } }
    ),
  ): Promise<NotificationSettingsWriteResult>;
  /** Load hand edits and Settings page saves into this session. Writes nothing. */
  reload(): Promise<NotificationSettingsSnapshot>;
};`;

const DETAILS = '_notificationSettingsDetails';
const WRITES = new Set(['set']);
const defaultTranslate: NotificationSettingsTranslate = (_key, fallback, vars) => formatMessage(fallback, vars);

/** Each idle check write spends model calls on every idle session it reaches, so the person approves every write. */
export function createNotificationSettingsApproval(t: NotificationSettingsTranslate): PoApprovalPolicy {
  const show = (value: unknown): string =>
    value === true
      ? t('notification.settings.on', 'on')
      : value === false
        ? t('notification.settings.off', 'off')
        : t('notification.settings.unset', 'not set');
  return {
    requirement: 'human',
    // Canonical input shape, so the approved call parses the same as the one the person saw.
    resolve: ([input]) => {
      const { scope, key, value } = parseNotificationSettingsEdit(input);
      if (key.startsWith('alerts.')) {
        const alertKey = key.slice('alerts.'.length);
        return [{ scope, alerts: { [alertKey]: value } }];
      }
      return [{ scope, [key]: value }];
    },
    describe: (input) => {
      const { scope, key, value } = parseNotificationSettingsEdit(input);
      const details =
        input && typeof input === 'object'
          ? ((input as Record<string, unknown>)[DETAILS] as { path: string; current?: boolean } | undefined)
          : undefined;
      const isAlertKey = key.startsWith('alerts.');
      const alertLabel = isAlertKey ? key.slice('alerts.'.length) : '';
      return {
        source: t('notification.settings.source', 'Notifications'),
        title: isAlertKey
          ? t('notification.settings.alertTitle', 'Change {alert} alerts ({scope})', { alert: alertLabel, scope })
          : key === 'idleCard'
            ? t('notification.settings.cardTitle', 'Change idle feedback cards ({scope})', { scope })
            : t('notification.settings.title', 'Change the idle check ({scope})', { scope }),
        summary: isAlertKey
          ? t(
              'notification.settings.alertReach',
              'Takes effect on the next alert. Muting silences interruptions only; cards, badges, and transcript history remain available.',
            )
          : key === 'idleCard'
            ? t(
                'notification.settings.cardReach',
                'New sessions use it; this one does too. Other running sessions keep their setting until they restart. Cards appear only while the idle check is on.',
              )
            : t(
                'notification.settings.reach',
                'New sessions use it; this one does too. Other running sessions keep their setting until they restart. Each check is one model call.',
              ),
        details: [
          ...(details ? [{ label: t('notification.settings.file', 'File'), value: details.path }] : []),
          ...(details ? [{ label: t('notification.settings.current', 'Now'), value: show(details.current) }] : []),
          {
            label: t('notification.settings.next', 'Afterwards'),
            value:
              value === null ? t('notification.settings.removed', 'removed, so the next layer applies') : show(value),
          },
        ],
      };
    },
  };
}

/** Help mode only: read and change notifications.idleCheck and notifications.idleCard. Writes ask the person and run for the main agent. */
export function createNotificationSettingsNamespace(
  options: NotificationSettingsNamespaceOptions,
): PoCodemodeNamespace {
  const approval = createNotificationSettingsApproval(options.translate ?? defaultTranslate);
  const settingFor = (key: NotificationSettingsKey) => {
    if (key === 'idleCheck' || key === 'idleCard') return options.settings[key];
    const alertKey = key.slice('alerts.'.length) as NotificationAlertSettingsKey;
    const handle = options.settings.alerts?.[alertKey];
    if (!handle) throw new Error(`Alert setting '${alertKey}' is unavailable in this session.`);
    return handle;
  };
  const all = (member: 'read' | 'reload', signal: AbortSignal) =>
    runSettings(
      options.invocation,
      Effect.gen(function* () {
        // Read the two layers concurrently once, then reuse their results only within this operation.
        const reads: LayerReads = new Map();
        const idleCheck = yield* options.settings.idleCheck.snapshot(member, reads);
        const idleCard = yield* options.settings.idleCard.snapshot(member, reads);
        const handles = options.settings.alerts;
        if (!handles) return { idleCheck, idleCard };
        const alerts = Object.fromEntries(
          yield* Effect.forEach(NOTIFICATION_ALERT_SETTINGS_KEYS, (key) =>
            Effect.map(handles[key].snapshot(member, reads), (view) => [key, view] as const),
          ),
        );
        return { idleCheck, idleCard, alerts };
      }),
      signal,
    );
  return {
    name: 'notificationSettings',
    summary:
      'Help mode only: read, set or reload notifications.alerts (approvals, input, finished), notifications.idleCheck, and notifications.idleCard. The person approves every write. Load codemode-how-to-notification-settings first.',
    portable: true,
    declarations: DECLARATIONS,
    approval: {
      set: {
        ...approval,
        async resolve(args: readonly unknown[]) {
          const [input] = await approval.resolve!(args);
          const { key } = parseNotificationSettingsEdit(input);
          return [
            {
              ...(input as Record<string, unknown>),
              [DETAILS]: await settingFor(key).approvalDetails(input),
            },
          ];
        },
      },
    },
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('notificationSettings belongs to another session.');
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const check = (member: string) => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('This code-mode run is over.');
        options.assertAvailable();
        if (!WRITES.has(member)) return;
        if (run.caller !== 'main') throw new Error(`notificationSettings.${member} needs the main agent.`);
        if (!run.approvedCall) throw new Error(`notificationSettings.${member} needs person approval.`);
      };
      const call: Record<'read' | 'set' | 'reload', (input?: unknown) => Promise<unknown>> = {
        read: () => all('read', run.signal),
        reload: () => all('reload', run.signal),
        set: (input) => settingFor(parseNotificationSettingsEdit(input).key).set(input),
      };
      const members: Record<string, unknown> = Object.create(null);
      for (const name of ['read', 'set', 'reload'] as const) {
        members[name] = async (input?: unknown) => {
          check(name);
          const result = await call[name](input);
          // A finished write is reported as done even if Help mode closed meanwhile.
          if (!WRITES.has(name)) check(name);
          return JSON.parse(JSON.stringify(result ?? null)) as unknown;
        };
      }
      return members;
    },
  };
}
