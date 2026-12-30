import type {
  PoAppliedProfileIdentity,
  PoSessionAssistant,
  PoSessionMemberStatus,
  PoSessionWorkflowStep,
} from './hubChannel';
import type { PoSessionStarter } from './packageApi';
import type { SessionShare } from './sessionAccess';

/** One cockpit session the server had open, enough to reopen its journal by id. */
export interface OpenSessionRecord {
  sessionId: string;
  workspaceId: string;
  cwd: string;
  /** Child checkout root, distinct from the parent grouping root for worktrees. */
  repoRoot?: string;
  /** Parent workspace path used only to restore the workspace identity. */
  groupingRoot?: string;
  name: string;
  createdAt: string;
  parentSessionId?: string;
  sessionProvenance?: string;
  /** Mirrors a workflow step session's run and job, so a dormant step keeps its place in the list. */
  workflowStep?: PoSessionWorkflowStep;
  interaction?: 'interactive' | 'unattended';
  /** Preserve workflow tool admission on host revival. */
  requireCodeMode?: boolean;
  /** Who started the session, so a revived session keeps the same owner. */
  startedBy?: PoSessionStarter;
  /** What the person who started it shared with their team. Absent means private. */
  share?: SessionShare;
  /** Mirrors the journal's groups so the rail can show them while the session is dormant. */
  groups?: readonly string[];
  /** Mirrors the journal's bot marker and its settings revision, so a dormant bot keeps both. */
  bot?: PoSessionAssistant;
  botRevision?: number;
  /** Only a fenced idle sweep can write this. Clear durably before admitting the next runtime. */
  idleAssistantRevision?: number;
  /** The session's last summary, kept so peers and the rail still see it while the session is dormant. */
  summary?: string;
  /** The session's member-set status, restored on revival until its expiry. */
  memberStatus?: PoSessionMemberStatus;
  /** The persona a coordinator was created with, so the host can give new workspaces the same coordinator. */
  coordinator?: OpenSessionCoordinator;
  /** Authoritative applied profile source identity mirrored from po-profile; absent until applied. */
  appliedProfile?: PoAppliedProfileIdentity;
}

interface OpenSessionCoordinator {
  profile: string;
  model?: string;
  name: string;
}
