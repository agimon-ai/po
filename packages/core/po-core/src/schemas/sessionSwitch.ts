/** Only public setting identifiers belong here, never configuration or a credential. */
export type SessionSwitchAxis = 'mode' | 'preset' | 'profile' | 'domains' | 'model' | 'thinking' | 'fast';
export type SessionSwitchValues = Partial<Record<SessionSwitchAxis, string[]>>;
/**
 * Declarative per-axis target op. `set` replaces the axis (full UI selection);
 * `patch` adds and removes independent items (plugin toggles on mode/domains).
 */
export type SessionSwitchOp = { kind: 'set'; values: string[] } | { kind: 'patch'; add?: string[]; remove?: string[] };
export type SessionSwitchOps = Partial<Record<SessionSwitchAxis, SessionSwitchOp>>;
export type SessionSwitchWinners = Record<string, { requestId: string; revision: number }>;
export interface SessionSwitchOutcome {
  requestId: string;
  id: string;
  status: 'accepted' | 'joined' | 'queued' | 'unchanged' | 'superseded' | 'rejected';
  reason?: string;
  winners?: SessionSwitchWinners;
}
export interface SessionSwitchStatus {
  winners?: SessionSwitchWinners;
  queued?: { id: string; to: SessionSwitchValues };
  held?: boolean;
  failedAxes?: string[];
  actual?: SessionSwitchValues;
  reason?: string;
  restored?: boolean;
  compactionFailed?: boolean;
  canSkipCompaction?: boolean;
  persistenceFailed?: boolean;
  resolution?: 'dismissed';
  /** Epoch milliseconds when this status was saved. */
  timestamp?: number;
  id: string;
  phase: 'waiting' | 'compacting' | 'applying' | 'complete' | 'failed';
  from: SessionSwitchValues;
  to: SessionSwitchValues;
  retryable: boolean;
}
/** A non-cancellable host write must still belong to this session ownership epoch. */
export interface SessionSwitchFence {
  readonly id: string;
  readonly epoch: number;
  current(): boolean;
}
export interface SessionSwitchRequest {
  /** Internal action coupled to this pick, never a public setting. */
  runtimeIntent?: { key: string; alwaysApply?: true };
  /** Derived operations (for example Plan sampler settings) share the mode toggle's fate. */
  requiresMode?: string;
  requestId?: string;
  from: SessionSwitchValues;
  to: SessionSwitchValues;
  /** Explicit ops win over ops derived from `from`/`to` (multi-value axes derive a patch, others a set). */
  ops?: SessionSwitchOps;
  authority: string;
  approvedPlan?: { path: string; sha256: string };
  validate(target?: SessionSwitchValues, signal?: AbortSignal): Promise<void>;
  snapshot?(signal?: AbortSignal): Promise<unknown>;
  rollback?(snapshot: unknown): Promise<void>;
  irreversible?: boolean;
  apply(signal?: AbortSignal, target?: SessionSwitchValues, fence?: SessionSwitchFence): Promise<void>;
  signal?: AbortSignal;
}
export interface SessionSwitchAdmission {
  collapsed?: boolean;
  winners?: SessionSwitchWinners;
  disposition?: 'started' | 'joined' | 'queued' | 'unchanged';
  status: 'accepted' | 'unchanged';
  id: string;
  settled: Promise<SessionSwitchStatus>;
}
export interface ModeSwitchFacts {
  readonly id: string;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly available: boolean;
  readonly supported: boolean;
}
export interface SessionSwitchCoordinator {
  /** Resolve a plugin's live action under the session's serialized mode pick. */
  routeMode?(facts: ModeSwitchFacts): 'invoke' | 'inverse' | 'unavailable';
  withModePick?<T>(
    intent: { id: string; enabled: boolean; requestId: string; onAdmission(a: SessionSwitchAdmission): void },
    run: () => Promise<T>,
  ): Promise<T>;
  request(change: SessionSwitchRequest): Promise<SessionSwitchAdmission>;
  outcome?(requestId: string): SessionSwitchOutcome | undefined;
  outcomeDetail?(
    requestId: string,
  ):
    | (SessionSwitchOutcome & { terminalPhase?: 'complete' | 'failed'; failedAxes: string[]; collapsed: boolean })
    | undefined;
  revisions?(): Record<string, number>;
  retry(id: string, requestId?: string, withoutCompaction?: boolean): Promise<SessionSwitchAdmission>;
  /** Releases the switch gate for a failed switch without retrying. */
  dismiss?(id: string, requestId?: string): Promise<void> | void;
  isApplying(): boolean;
  /** True while a switch is waiting, compacting or applying. Route even no-op selections through `request`. */
  hasActive?(): boolean;
  cancel(): void;
  current(): SessionSwitchStatus | undefined;
  subscribe(listener: (status: SessionSwitchStatus) => void): () => void;
}
