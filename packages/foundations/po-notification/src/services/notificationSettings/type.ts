import type { HostConfigService, WorkspaceConfigService } from '@agimon-ai/po-config';
import type { FileSystem, readTextIfExists } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Context, Path } from 'effect';

export type NotificationSettingsScope = 'host' | 'workspace';
export type NotificationAlertSettingsKey = 'approvals' | 'input' | 'finished';
/** The on/off keys under `notifications` that Help mode can change. */
export type NotificationSettingsKey =
  | 'idleCheck'
  | 'idleCard'
  | 'alerts.approvals'
  | 'alerts.input'
  | 'alerts.finished';

export interface NotificationSettingsOptions {
  readonly invocation: Context.Service.Shape<typeof PoInvocation>;
  readonly hostConfig: () => HostConfigService | undefined;
  readonly workspaceConfig: () => WorkspaceConfigService | undefined;
  readonly path: Path.Path;
  readonly fs: FileSystem;
  readonly ioContext: Parameters<typeof readTextIfExists>[2];
  readonly homeDirectory: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly workspaceRoot: string;
  readonly key: NotificationSettingsKey;
  /** The session's merged value when it started, from the injected po/config snapshot. */
  readonly startValue: () => boolean | undefined;
}

export interface NotificationSettingsFile {
  readonly path: string;
  readonly value?: boolean;
  readonly error?: string;
}

export interface NotificationSettingsView {
  readonly host: NotificationSettingsFile;
  readonly workspace?: NotificationSettingsFile;
  /** What the files say now: workspace, then host, then off. */
  readonly saved: boolean;
  /** What this session uses. */
  readonly active: boolean;
  readonly reloadNeeded: boolean;
}

export interface NotificationSettingsWriteResult {
  readonly scope: NotificationSettingsScope;
  readonly path: string;
  readonly key: NotificationSettingsKey;
  readonly value: boolean | null;
  readonly active: boolean;
}
