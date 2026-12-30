export interface LiveSessionMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
}

/** Optional metadata supplied by the authorized session endpoint. */
export interface LiveSessionContextMetadata {
  readonly title?: string;
  readonly workspaceLabel?: string;
  readonly activeModes?: readonly string[];
  readonly phase?: string;
  readonly workSummary?: string;
}

/** Typed, bounded snapshot of the currently selected, authorized Po session for Live Voice grounding. */
export interface LiveSessionContextSnapshot {
  readonly sessionId: string;
  readonly sessionIncarnation?: string;
  readonly workspaceLabel?: string;
  readonly title?: string;
  readonly activeModes?: readonly string[];
  readonly phase?: string;
  readonly workSummary?: string;
  /** What the main agent, Fast and Live work on together: the goal, the plan and the step it is at. */
  readonly task?: string;
  readonly messages: readonly LiveSessionMessage[];
  readonly question?: unknown;
  readonly pendingQuestionCount: number;
  readonly pendingApprovalCount: number;
  readonly moved: boolean;
  readonly truncated: boolean;
  readonly degraded: boolean;
}

export interface NormalizeLiveSessionContextOptions {
  readonly sessionId: string;
  readonly cwd?: string;
  readonly title?: string;
  readonly sessionIncarnation?: string;
  readonly moved: boolean;
  readonly degraded?: boolean;
  readonly pendingApprovalCount?: number;
}
