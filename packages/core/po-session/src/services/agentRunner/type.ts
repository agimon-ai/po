import type { PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { Clock } from 'effect';

/** The slice of the host approval queue an unattended child needs: what it still waits on, and giving it up. */
export interface AgentRunApprovals {
  unsettled(sessionId: string): Promise<readonly unknown[]>;
  abandon(sessionId: string): Promise<number>;
}

export interface AgentRunDependencies {
  /** The owning session; every child is its direct child. */
  readonly sessionId: string;
  /** The owning session's directory, used when a run names no cwd. */
  readonly cwd: string | undefined;
  readonly sessions:
    | Pick<PoHubSessionService, 'create' | 'prompt' | 'readExecutionState' | 'readMessages' | 'abort' | 'release'>
    | undefined;
  readonly approvals: () => AgentRunApprovals | undefined;
  /** Ends with the owning plugin; aborts every active run. */
  readonly lifetime: AbortSignal;
  readonly pollMs?: number;
  readonly clock?: Clock.Clock;
  /** A cleanup step that failed after the run already had its outcome. */
  readonly onError?: (error: unknown) => void;
}
