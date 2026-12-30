import type { PoApprovalPolicy } from '@agimon-ai/po-core/approval';

import type { WorktreeContext, WorktreeOperations } from '../worktreeOperations';

export interface WorktreeApprovalOptions {
  operations: Pick<WorktreeOperations, 'inspectClose' | 'previewPrune'>;
  /** The calling session, read at check time so a moved session inspects its own repository. */
  context: () => WorktreeContext;
}

export interface WorktreeApprovalPolicies {
  /** Per member, keyed as `PoCodemodeNamespace.approval` expects. */
  namespace: { close: PoApprovalPolicy; prune: PoApprovalPolicy };
  /** For the `run_worktree` tool, whose argument list is `[parameters]`. */
  tool: PoApprovalPolicy;
}

/** What the card shows, saved into the pinned arguments so describe never re-reads the tree. */
export interface WorktreeApprovalPreview {
  summary: string;
  details: { label: string; value: string }[];
  content: string;
}
