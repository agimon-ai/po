import type { WorktreeRecord } from '../../types/worktreeRegistry';
import type { GitTelemetry } from '../gitTelemetry';
import type { WorktreeOperations } from '../worktreeOperations';
import type { WorktreeWorkflows } from '../worktreeWorkflows/type';

export interface WorktreeNamespaceOptions {
  operations: WorktreeOperations;
  workflows?: () => WorktreeWorkflows | undefined;
  /** The calling session; `cwd` is read at call time so a moved session finds its own repository. */
  execution: { readonly cwd: string; readonly sessionId: string };
  assertAvailable(): void;
  /** After an action that changed worktrees, so open panels refresh without a reload. */
  onChanged?: (records: readonly WorktreeRecord[]) => void;
  telemetry?: GitTelemetry;
}
