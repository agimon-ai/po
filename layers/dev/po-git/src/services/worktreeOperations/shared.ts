import type { PoHubSessionSelection, PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { PoSessionDeliveryService } from '@agimon-ai/po-session';
import type { GitEngineService } from '@agimon-ai/po-sparo';

import type {
  WorktreeGit,
  WorktreeRecord,
  WorktreeSetupStage,
  WorktreeWorkflow,
  WorktreeWorkflowCloseEvidence,
} from '../../types/worktreeRegistry';
import type { GitInvocation } from '../gitEffect';
import type { GitHost } from '../gitHost';
import type { GitHostCapabilities } from '../gitHostCapabilities';
import type { GitTelemetry } from '../gitTelemetry';
import type { WorktreeRift } from '../riftCli';
import type { WorktreeConfig } from '../worktreeConfig/type';
import type { WorktreeMessageInbox } from '../worktreeEvents';
import type { PrunePlan } from '../worktreeNaming';

/** Portable worktree operation shapes, shared by the Node implementation and its edge twin. */
export interface WorktreeContext {
  /** Where the calling session is working, used to find the repository. */
  cwd: string;
  inspectionOnly?: boolean;
  /**
   * The calling session, recorded as the new session's parent. Absent when the
   * new-session dialog opens a top-level worktree session for the workspace.
   */
  sessionId?: string;
}

export interface SpawnWorktreeRequest {
  branch: string;
  baseRef?: string;
  /** Sparse checkout selection, independent of selection.profile. */
  sparseProfile?: string;
  name?: string;
  task?: string;
  /** Host-owned execution setup, exposed by the UI rather than the agent tool. */
  reservationId?: string;
  /** `existing` checks out a branch that already exists instead of creating one from `baseRef`. */
  checkout?: 'new' | 'existing';
  /** With `existing`: the branch exists only on this remote; a local tracking branch is created. */
  remote?: string;
  /** The launcher's profile choice for the new session, left out when none was made. */
  selection?: PoHubSessionSelection;
}

export interface SpawnOptions {
  /** Trusted workflow launcher only. Never part of tool or HTTP input. */
  workflow?: Pick<WorktreeWorkflow, 'attemptId' | 'fingerprint'>;
  preset?: string;
  /** Aborted when the caller gives up, so a spawn nobody is waiting for stops. */
  signal?: AbortSignal;
  /** Phase labels, for a caller that can show them while the work runs. */
  onProgress?: (label: string) => void;
}

/**
 * What a person approved for a close, re-read on replay. Any drift means the
 * approval described a different tree, so the close refuses with `approval_stale`.
 */
export interface WorktreeClosePins {
  /** sha256 of the sorted dirty file list, or `unknown` when git status failed. */
  expectedDirtyDigest: string;
  /** HEAD of the checkout, `unknown` when unreadable, `absent` when the folder is gone. */
  expectedHeadSha: string;
  /** The live session the close stops without owning it, or `none`. */
  expectedSessionId: string;
}

export interface WorktreeClosePreview {
  record: WorktreeRecord;
  /** Undefined when git status failed under force. */
  dirtyFiles: string[] | undefined;
  /** True when the close stops a live session the caller neither runs nor parents. */
  stopsUnownedSession: boolean;
  pins: WorktreeClosePins;
}

/** The ids a prune destroys, sorted, so an approval can pin exactly them. */
export function pruneIds(plan: Pick<PrunePlan, 'remove' | 'forget'>): string[] {
  return [...plan.remove, ...plan.forget].map((record) => record.id).sort();
}

export interface WorktreeOperations {
  workspaceHistory(cwd: string, signal: AbortSignal): Promise<{ id: string; committedAt: number }[]>;
  workspaceStatus(cwd: string, signal: AbortSignal): Promise<{ dirtyCount: number; changes: string[] }>;
  profiles(
    context: WorktreeContext,
    baseRef?: string,
    options?: SpawnOptions,
  ): Promise<{ sparseProfiles?: string[]; defaultSparseProfile?: string }>;
  expand(
    context: WorktreeContext,
    id: string,
    folders: readonly string[],
    options?: SpawnOptions,
  ): Promise<WorktreeRecord>;
  reapply(context: WorktreeContext, id: string, options?: SpawnOptions): Promise<WorktreeRecord>;
  spawn(context: WorktreeContext, request: SpawnWorktreeRequest, options?: SpawnOptions): Promise<WorktreeRecord>;
  linkWorkflow(context: WorktreeContext, id: string, workflow: WorktreeWorkflow): Promise<WorktreeRecord>;
  close(
    context: WorktreeContext,
    id: string,
    force: boolean,
    expectedWorkflow?: WorktreeWorkflowCloseEvidence,
    pins?: WorktreeClosePins,
  ): Promise<WorktreeRecord>;
  /** Read-only: the refusals and evidence close would act on, without closing. */
  inspectClose(context: WorktreeContext, id: string, force: boolean): Promise<WorktreeClosePreview>;
  list(context: WorktreeContext): Promise<WorktreeRecord[]>;
  status(context: WorktreeContext, id: string): Promise<{ record: WorktreeRecord; dirtyFiles: string[] }>;
  merge(context: WorktreeContext, id: string, message?: string): Promise<WorktreeRecord>;
  /** With `expectedIds`, refuses with `approval_stale` unless the plan destroys exactly those ids. */
  prune(context: WorktreeContext, dryRun: boolean, expectedIds?: readonly string[]): Promise<PrunePlan>;
  /** Read-only prune plan: nothing is written, not even reconciled records. */
  previewPrune(context: WorktreeContext): Promise<PrunePlan>;
  send(context: WorktreeContext, id: string, message: string): Promise<void>;
  messages(context: WorktreeContext, id: string): Promise<import('../worktreeEvents').WorktreeMessage[]>;
}

export interface WorktreeOperationsDeps {
  gitHost?: GitHost;
  invocation?: GitInvocation;
  telemetry?: Pick<GitTelemetry, 'failed'>;
  git: WorktreeGit;
  gitEngine?: () => GitEngineService | undefined;
  /** Trusted plugin-resolved installed CLI, never a request parameter. */
  sparoCliPath?: () => string | undefined;
  /** One bounded handoff to the child's own runner provider, without registry access. */
  startSetup?: (sessionId: string, command: string, signal?: AbortSignal) => Promise<WorktreeSetupStage>;
  signal?: AbortSignal;
  /** A composition-owned snapshot reader, using admitted PoFs on wired hosts. */
  worktreeConfig?: (root: string) => Promise<WorktreeConfig>;
  /** Used instead of git worktrees when the repository has a `.rift.toml`. */
  rift?: WorktreeRift;
  /** The canonical hub-owned session lifecycle. */
  sessionService?: PoHubSessionService;
  /** Legacy in-memory fallback used outside the fixed Session composition. */
  messageInbox?: WorktreeMessageInbox;
  /** Reads the active Session provider when an operation executes. */
  sessionDelivery?: () => PoSessionDeliveryService | undefined;
  homeDir?: string;
  /** Host-admitted environment, read for PO_HOME. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Injected so a record's createdAt is reproducible in a test. */
  now?: () => Date;
  host?: GitHostCapabilities;
}
