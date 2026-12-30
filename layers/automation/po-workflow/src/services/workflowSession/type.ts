import type { PoChildReportService, PoSessionActivity } from '@agimon-ai/po-core/hubChannel';

import type { WorkflowRunView } from '../../types/webWorkflows';

/** A notice posted into the workflow session's own conversation; it never starts a turn. */
export interface WorkflowSessionNotice {
  title: string;
  body: string;
  level: 'info' | 'error';
}

/** What a workflow session's lifecycle needs from its host, injected so it can be driven in a test. */
export interface WorkflowSessionLifecycleDeps {
  /** The session that launched this one; it alone may release it. */
  readonly parentSessionId: string | undefined;
  translate?: (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
  publishActivity?(activity: PoSessionActivity | undefined): void;
  postNotice(notice: WorkflowSessionNotice): Promise<void>;
  /** True while the agent has no turn running and nothing queued. */
  isIdle(): Promise<boolean>;
  /** Asks the parent to release this session; false when the parent cannot hear it yet. */
  requestRelease?(parentSessionId: string, runKeys: readonly string[]): boolean;
  /** Calls back when the parent can hear this session again; returns the unsubscribe. */
  onPeerReady?(listener: (peerSessionId: string) => void): () => void;
  /** This session and its workspace: a handed-off run's end is reported to the launcher as this child's. */
  readonly sessionId?: string;
  readonly workspaceId?: string;
  /** The host's child-report ledger, resolved per report; absent without the session layer. */
  childReports?(): PoChildReportService | undefined;
  /** Starts a turn here with a host message, so the owner agent diagnoses a failed run. */
  steer?(text: string, requestId: string): Promise<void>;
}

export interface WorkflowSessionLifecycle {
  /** Feed the runs this session owns, each time they are published. */
  observe(runs: readonly WorkflowRunView[]): Promise<void>;
  /** An agent turn started here: the reader is engaged, so a success never releases the session. */
  agentStarted(): void;
  dispose(): void;
}
