import type { NotificationsConfig } from '@agimon-ai/po-config';
import {
  globalPoConfigPath,
  parsePoConfig,
  repositoryPoConfigPath,
  writePoConfigValuesAsync,
} from '@agimon-ai/po-config';
import { Cause, Effect, Exit } from 'effect';

import { NotificationOperationError } from '../../dataTypes/notificationErrors';
import { DEFAULT_NOTIFICATION_ALERTS } from '../notificationPolicy';
import type {
  NotificationAlertSettingsKey,
  NotificationSettingsFile,
  NotificationSettingsKey,
  NotificationSettingsOptions,
  NotificationSettingsScope,
  NotificationSettingsView,
  NotificationSettingsWriteResult,
} from './type';

export const NOTIFICATION_SETTINGS_KEYS = [
  'idleCheck',
  'idleCard',
  'alerts.approvals',
  'alerts.input',
  'alerts.finished',
] as const satisfies readonly NotificationSettingsKey[];

export const NOTIFICATION_ALERT_SETTINGS_KEYS = [
  'approvals',
  'input',
  'finished',
] as const satisfies readonly NotificationAlertSettingsKey[];

interface NotificationLayer {
  notifications: NotificationsConfig | undefined;
  invalidPaths: string[];
}

export type LayerReads = Map<string, Effect.Effect<NotificationLayer, Cause.UnknownError | NotificationOperationError>>;

export async function runSettings<A>(
  invocation: NotificationSettingsOptions['invocation'],
  program: Effect.Effect<A, Cause.UnknownError | NotificationOperationError>,
  signal?: AbortSignal,
): Promise<A> {
  const exit = await invocation.runExit(program, { signal });
  if (Exit.isSuccess(exit)) return exit.value;
  const error = Cause.squash(exit.cause);
  throw error instanceof NotificationOperationError || Cause.isUnknownError(error) ? error.cause : error;
}

const DEFAULT_VALUES: Record<NotificationSettingsKey, boolean> = {
  idleCheck: false,
  idleCard: false,
  'alerts.approvals': DEFAULT_NOTIFICATION_ALERTS.approvals,
  'alerts.input': DEFAULT_NOTIFICATION_ALERTS.input,
  'alerts.finished': DEFAULT_NOTIFICATION_ALERTS.finished,
};

function keyPathFor(key: NotificationSettingsKey): string[] {
  if (key.startsWith('alerts.')) return ['notifications', 'alerts', key.slice('alerts.'.length)];
  return ['notifications', key];
}

function readNotificationConfigValue(
  notifications: NotificationsConfig | undefined,
  key: NotificationSettingsKey,
): boolean | undefined {
  if (key === 'idleCheck') return notifications?.idleCheck;
  if (key === 'idleCard') return notifications?.idleCard;
  if (key === 'alerts.approvals') return notifications?.alerts?.approvals;
  if (key === 'alerts.input') return notifications?.alerts?.input;
  return notifications?.alerts?.finished;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Execution and approval share one validator: exactly one key; `null` removes the file's value, so the next layer applies. */
export function parseNotificationSettingsEdit(input: unknown): {
  scope: NotificationSettingsScope;
  key: NotificationSettingsKey;
  value: boolean | null;
} {
  const change = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  if (change.scope !== 'host' && change.scope !== 'workspace') throw new Error("scope must be 'host' or 'workspace'.");
  const topKeys = (['idleCheck', 'idleCard'] as const).filter((key) => key in change);
  const alertsInput = change.alerts;
  const alertEntries: Array<{ key: NotificationSettingsKey; value: unknown }> = [];
  if (alertsInput !== undefined) {
    if (!alertsInput || typeof alertsInput !== 'object' || Array.isArray(alertsInput)) {
      throw new Error('alerts must be an object with one of approvals, input, or finished.');
    }
    const alertsObj = alertsInput as Record<string, unknown>;
    for (const k of Object.keys(alertsObj)) {
      if (!NOTIFICATION_ALERT_SETTINGS_KEYS.includes(k as NotificationAlertSettingsKey)) {
        throw new Error(`Unknown alerts key '${k}'. Pass approvals, input, or finished.`);
      }
      alertEntries.push({ key: `alerts.${k as NotificationAlertSettingsKey}`, value: alertsObj[k] });
    }
  }
  const total = topKeys.length + alertEntries.length;
  if (total !== 1) {
    throw new Error('Pass exactly one of idleCheck, idleCard, or one alerts.{approvals,input,finished} key.');
  }
  if (topKeys.length === 1) {
    const key = topKeys[0]!;
    const value = change[key];
    if (typeof value !== 'boolean' && value !== null) {
      throw new Error(`${key} must be true, false, or null to remove the value.`);
    }
    return { scope: change.scope, key, value };
  }
  const entry = alertEntries[0]!;
  if (typeof entry.value !== 'boolean' && entry.value !== null) {
    throw new Error(`${entry.key} must be true, false, or null to remove the value.`);
  }
  return { scope: change.scope, key: entry.key, value: entry.value };
}

/**
 * One `notifications.<key>` on/off setting for one session. It starts from the session's config snapshot;
 * `set` and `reload` re-read the files into this session only.
 * ponytail: a Settings page save reaches running sessions only through `reload()`; new sessions read it at start.
 */
export function createNotificationSettings(options: NotificationSettingsOptions) {
  const { key } = options;
  let override: boolean | undefined;
  const files = () => {
    const host = globalPoConfigPath(options.homeDirectory, options.environment, options.path);
    const workspace = repositoryPoConfigPath(options.workspaceRoot, options.environment, options.path);
    // A session rooted at Po's home reads its config file as the host layer only.
    return workspace === host ? { host } : { host, workspace };
  };
  const readLayer = (path: string) =>
    Effect.tryPromise({
      catch: (cause) => new NotificationOperationError({ cause }),
      try: async () => {
        const source = path === files().host ? options.hostConfig() : options.workspaceConfig();
        if (!source) throw new Error('Notification settings are unavailable.');
        const layer = await source.read({ lenient: true });
        if (layer.path !== path) throw new Error('Notification settings belong to another scope.');
        // Lenient reads omit rejected values. Recover their paths without exposing YAML in parser messages.
        const invalidPaths =
          layer.text === undefined
            ? []
            : parsePoConfig(layer.text, path, { lenient: true })
                .diagnostics.filter((issue) => issue.kind === 'invalid-value')
                .map((issue) => issue.path);
        return { notifications: layer.settings.notifications, invalidPaths };
      },
    });
  const readFile = (path: string, reads?: LayerReads): Effect.Effect<NotificationSettingsFile> =>
    Effect.gen(function* () {
      let layer = reads?.get(path);
      if (!layer) {
        layer = reads ? yield* Effect.cached(readLayer(path)) : readLayer(path);
        reads?.set(path, layer);
      }
      const { notifications, invalidPaths } = yield* layer;
      const field = 'notifications.' + key;
      for (const invalid of invalidPaths) {
        if (invalid === '<root>') return { path, error: 'Invalid config.yaml. Expected a YAML object.' };
        if (invalid === field) return { path, error: field + ' must be true or false.' };
        if (field.startsWith(invalid + '.')) return { path, error: 'Invalid ' + invalid + ' settings.' };
      }
      const value = readNotificationConfigValue(notifications, key);
      return value === undefined ? { path } : { path, value };
    }).pipe(Effect.catch((error) => Effect.succeed({ path, error: errorText(error.cause) })));
  const fallback = DEFAULT_VALUES[key];
  const active = () => override ?? options.startValue() ?? fallback;
  const snapshot = (member: 'read' | 'reload', reads?: LayerReads): Effect.Effect<NotificationSettingsView> =>
    Effect.gen(function* () {
      const paths = files();
      const [host, workspace] = yield* Effect.all(
        [
          readFile(paths.host, reads),
          paths.workspace === undefined ? Effect.undefined : readFile(paths.workspace, reads),
        ],
        { concurrency: 2 },
      );
      const saved = workspace?.value ?? host.value ?? fallback;
      // An unreadable file keeps the current value rather than silently turning the setting off.
      if (member === 'reload' && host.error === undefined && workspace?.error === undefined) override = saved;
      const current = active();
      return { host, ...(workspace ? { workspace } : {}), saved, active: current, reloadNeeded: saved !== current };
    });

  return {
    enabled: (): boolean => active(),
    snapshot,
    read: (reads?: LayerReads) => runSettings(options.invocation, snapshot('read', reads)),
    reload: (reads?: LayerReads) => runSettings(options.invocation, snapshot('reload', reads)),
    /** The file a write would change and its current value, for the approval card. */
    async approvalDetails(input: unknown): Promise<{ path: string; current: boolean | undefined }> {
      const { scope } = parseNotificationSettingsEdit(input);
      const file = await runSettings(options.invocation, readFile(fileFor(scope)));
      return { path: file.path, current: file.value };
    },
    async set(input: unknown): Promise<NotificationSettingsWriteResult> {
      const { scope, value } = parseNotificationSettingsEdit(input);
      const path = fileFor(scope);
      const keyPath = keyPathFor(key);
      return runSettings(
        options.invocation,
        Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () =>
              writePoConfigValuesAsync(
                options.fs,
                path,
                [value === null ? { keyPath } : { keyPath, value }],
                options.ioContext,
                { path: options.path, scope: scope === 'host' ? 'host' : 'repository' },
              ),
            catch: (cause) => new NotificationOperationError({ cause }),
          });
          const { active: now } = yield* snapshot('reload');
          return { scope, path, key, value, active: now };
        }),
      );
    },
  };

  function fileFor(scope: NotificationSettingsScope): string {
    const paths = files();
    if (scope === 'host') return paths.host;
    if (paths.workspace === undefined)
      throw new Error('This session has no workspace config.yaml apart from the host one. Use host.');
    return paths.workspace;
  }
}

export type NotificationSettings = ReturnType<typeof createNotificationSettings>;
