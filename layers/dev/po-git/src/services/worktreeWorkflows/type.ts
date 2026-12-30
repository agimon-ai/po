import type {
  PoWorkflowAdmission,
  PoWorkflowAdmissionOverrides,
  PoWorkflowAdmissionsService,
  PoWorkflowDefinitionRef,
  PoWorkflowRunsService,
} from '@agimon-ai/po-core/workflow';

import type { WorktreeGit, WorktreeRegistryStore } from '../../types/worktreeRegistry';
import type { remoteBranchHead, revision } from '../gitCli';
import type { GitInvocation } from '../gitEffect';
import type { GitHostCapabilities } from '../gitHostCapabilities';
import type { WorktreeOperations } from '../worktreeOperations';

export interface WorktreeWorkflowStartInput {
  attemptId: string;
  definition: PoWorkflowDefinitionRef;
  branch?: string;
  sparseProfile?: string;
  preset?: string;
  /** Trusted in-process callers only. The model-facing namespace exposes inputs, not overrides. */
  overrides?: Omit<PoWorkflowAdmissionOverrides, 'targetSessionId'>;
}

export interface WorktreeWorkflowStart {
  worktreeId: string;
  sessionId: string;
  branch: string;
  admission: PoWorkflowAdmission;
}

export interface WorktreeWorkflows {
  start(input: WorktreeWorkflowStartInput, signal?: AbortSignal): Promise<WorktreeWorkflowStart>;
  reconcile(signal?: AbortSignal): Promise<void>;
}

export interface WorktreeWorkflowsOptions {
  invocation?: GitInvocation;
  sessionId: string;
  cwd: string;
  homeDirectory: string;
  environment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
  operations: WorktreeOperations;
  git: Pick<WorktreeGit, 'repositoryRoot' | 'dirtyFiles' | 'currentBranch' | 'listWorktreePaths' | 'remoteBaseRef'> & {
    revision: typeof revision;
    remoteBranchHead: typeof remoteBranchHead;
  };
  admissions(): PoWorkflowAdmissionsService | undefined;
  runs(): PoWorkflowRunsService | undefined;
  /** Testable canonical store binding. All read/modify/write work uses its transaction. */
  registry?(repositoryRoot: string): Promise<WorktreeRegistryStore>;
  onError(error: unknown, phase: 'settle' | 'reconcile'): void;
  host?: GitHostCapabilities;
}
