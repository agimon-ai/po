import type { PoSessionCoordination } from '@agimon-ai/po-core/packageApi';
import type { RemoteExecutionService, ExecutionPlacement } from '@agimon-ai/po-core/sharedModels';

export interface CoordinatorSessionsOptions {
  /** The calling session's provenance, read live. */
  provenance(): string | undefined;
  /** Host authorization bound to this session. */
  coordination(): PoSessionCoordination | undefined;
  remoteExecution?(): Pick<RemoteExecutionService, 'admit' | 'readiness'> | undefined;
  /** Told the id of each session this one starts. It handles its own failures: a start is never undone by it. */
  started?(sessionId: string): Promise<void>;
}

export interface StartSessionInput {
  name: string;
  brief: string;
  workspaceId?: string;
  placement?: ExecutionPlacement;
  attemptId?: string;
}

export interface StartSessionResult {
  sessionId: string;
  /** Session creation committed, but its first prompt failed. Do not retry the start. */
  promptError?: string;
  /** True when the session took the brief as its goal, false when it read it as an ordinary prompt. */
  goal?: boolean;
}
export interface SetDecisionBoundaryInput {
  decisionBoundary: string | null;
  expectedRevision?: number;
}

export interface SetDecisionBoundaryResult {
  workspaceId: string;
  decisionBoundary: string | null;
  decisionBoundaryRevision: number;
  decisionBoundaryAuthor?: { readonly kind: 'owner' } | { readonly kind: 'member'; readonly sessionId: string };
}
