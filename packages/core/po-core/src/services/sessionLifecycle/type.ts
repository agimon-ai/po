import type {
  PoSessionLifecycle,
  PoSessionLifecycleListener,
  PoSessionLifecycleSnapshot,
  PoSessionLifecycleState,
  PoSessionLifecycleTrigger,
} from '../../schemas/sessionLifecycle';

export interface PoSessionLifecycleOptions {
  onError?: (error: unknown) => void;
  gateTimeoutMs?: number;
}

export interface PoSessionLifecycleFailure {
  readonly reason: string;
  readonly retryable: boolean;
}

export interface PoSessionLifecycleAttempt {
  readonly id: number;
  readonly sessionId: string;
  readonly signal: AbortSignal;
}

/** Host-only operations. Plugins receive a view bound to the attempt in their own scope. */
export interface PoSessionLifecycleAuthority {
  snapshot(sessionId: string): PoSessionLifecycleSnapshot | undefined;
  list(): readonly PoSessionLifecycleSnapshot[];
  subscribe(listener: PoSessionLifecycleListener): () => void;
  rememberDormant(sessionId: string): void;
  seal(): void;
  begin(
    sessionId: string,
    trigger: PoSessionLifecycleTrigger,
    join?: PoSessionLifecycleAttempt,
  ): PoSessionLifecycleAttempt;
  /** Returns false for obsolete attempts; illegal transitions on the current attempt throw. */
  transition(
    sessionId: string,
    attemptId: number,
    state: Exclude<PoSessionLifecycleState, 'opening'>,
    reason?: string,
  ): boolean;
  fail(sessionId: string, attemptId: number, error: unknown, outcome: { cancelled: boolean; recorded: boolean }): void;
  classify(error: unknown): PoSessionLifecycleFailure;
  opening(sessionId: string): PoSessionLifecycleAttempt | undefined;
  sessionView(attempt: PoSessionLifecycleAttempt, own?: (dispose: () => void) => void): PoSessionLifecycle;
  runGates(attempt: PoSessionLifecycleAttempt, signal?: AbortSignal): Promise<void>;
}
