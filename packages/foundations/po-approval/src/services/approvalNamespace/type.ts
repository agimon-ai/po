import type { ApprovalSession } from '../approvalSession/type';

export interface ApprovalNamespaceOptions {
  readonly sessionId: string;
  /** This session's approvals; undefined while no queue is bound here. */
  current(): ApprovalSession | undefined;
}
