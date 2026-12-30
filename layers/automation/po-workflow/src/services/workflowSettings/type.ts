import type {
  WorkflowRecoveryPolicy,
  WorkflowRecoverySettings,
  WorkflowRecoverySettingsRuntime,
} from '../workflowRecoverySettings/type';

export type WorkflowSettingsScope = 'host' | 'workspace';

export interface WorkflowSettingsOptions {
  readonly runtime: WorkflowRecoverySettingsRuntime;
  /** Read per call: the host-wide copy, or this session's own. */
  readonly settings: () => WorkflowRecoverySettings;
}

export interface WorkflowSettingsFile {
  readonly path: string;
  /** Absent when the file leaves the setting unset. */
  readonly checkEdits?: boolean;
  /** Why the file could not be read. */
  readonly error?: string;
}

export interface WorkflowSettingsView {
  readonly host: WorkflowSettingsFile;
  readonly workspace?: WorkflowSettingsFile;
  /** What the next recovery in this workspace uses. */
  readonly active: WorkflowRecoveryPolicy;
  /** What the files say now; differs from `active` after a hand edit until `reload()`. */
  readonly saved: WorkflowRecoveryPolicy;
  readonly reloadNeeded: boolean;
  /** False when a change reaches only this session, on a host that shares no settings. */
  readonly shared: boolean;
}

export interface WorkflowSettingsWriteResult {
  readonly scope: WorkflowSettingsScope;
  readonly path: string;
  readonly checkEdits: boolean | null;
  readonly saved: true;
  /** Whether assistants now use it; false with `error` when the shared copy could not be refreshed. */
  readonly active: boolean;
  readonly appliesTo: 'every session on this host' | 'this session only';
  readonly error?: string;
}

export interface WorkflowSettingsReloadResult {
  readonly refreshed: number;
  readonly failed: readonly { readonly file: string; readonly error: string }[];
  readonly appliesTo: WorkflowSettingsWriteResult['appliesTo'];
}
