import type { WorkflowRuntimeContext } from '../workflowRuntime/type';

/** Where the effective value came from. `unreadable` means a config file could not be read, so edits are checked. */
export type WorkflowRecoverySettingSource = 'workspace' | 'host' | 'default' | 'unreadable';

export interface WorkflowRecoveryPolicy {
  readonly checkEdits: boolean;
  readonly source: WorkflowRecoverySettingSource;
  readonly error?: string;
}

/** The config files one runtime's setting comes from. `workspace` is absent when the session is rooted at the host's own folder. */
export interface WorkflowRecoverySettingFiles {
  readonly host: string;
  readonly workspace?: string;
}

/** What a runtime needs to locate and read its config files. */
export type WorkflowRecoverySettingsRuntime = Pick<
  WorkflowRuntimeContext,
  'fs' | 'path' | 'cwd' | 'homeDirectory' | 'baseEnvironment' | 'ioContext' | 'hostConfig' | 'workspaceConfig'
>;

export interface WorkflowRecoverySettingsRefresh {
  readonly refreshed: number;
  readonly failed: readonly { readonly file: string; readonly error: string }[];
}

export interface WorkflowRecoverySettings {
  /** False for a session-only copy: a change reaches only that session. */
  readonly shared: boolean;
  files(runtime: WorkflowRecoverySettingsRuntime): WorkflowRecoverySettingFiles;
  /** Loaded once per workspace and then served from memory until a refresh. */
  policy(runtime: WorkflowRecoverySettingsRuntime): Promise<WorkflowRecoveryPolicy>;
  /**
   * Rereads every loaded workspace after a host change, or only the matching ones after a workspace change.
   * A workspace whose files cannot be read keeps its previous value and is reported in `failed`.
   */
  refresh(
    runtime: WorkflowRecoverySettingsRuntime,
    change: { readonly scope: 'host' } | { readonly scope: 'workspace'; readonly file: string },
  ): Promise<WorkflowRecoverySettingsRefresh>;
}
