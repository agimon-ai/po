export type DiReadinessStatus = 'pending' | 'ready' | 'degraded' | 'failed' | 'withdrawn' | 'disposed';
export type DiReadinessPolicy = 'publish-immediately' | 'await-ready-before-commit';
export type DiLifecycleMilestone =
  | 'declared'
  | 'prepared'
  | 'published'
  | 'discovered'
  | 'callable'
  | 'leased'
  | 'retiring'
  | 'withdrawn';

export type DiReadinessTerminalKind =
  | 'ready'
  | 'degraded'
  | 'withdrawn'
  | 'superseded'
  | 'failed'
  | 'timedOut'
  | 'cancelled'
  | 'disposed';

export interface DiReadinessSnapshot {
  readonly generationId: number;
  readonly status: DiReadinessStatus;
  readonly reason?: string;
}

export interface DiReadinessState {
  readonly generationId: number;
  readonly incarnation?: symbol;
  readonly status: DiReadinessStatus;
  readonly milestone: DiLifecycleMilestone;
  readonly revision: number;
  readonly reason?: string;
}

export type DiReadyOutcome = DiReadinessSnapshot | { readonly status: 'aborted' | 'timeout' };

export type DiReadinessOutcome =
  | {
      readonly status: 'ready';
      readonly generationId: number;
      readonly key?: string;
      readonly incarnation?: symbol;
    }
  | {
      readonly status: 'degraded';
      readonly generationId: number;
      readonly reason?: string;
      readonly key?: string;
      readonly incarnation?: symbol;
    }
  | {
      readonly status: 'withdrawn';
      readonly reason?: string;
      readonly key?: string;
      readonly generationId?: number;
    }
  | {
      readonly status: 'superseded';
      readonly generationId: number;
      readonly currentGenerationId: number;
      readonly key?: string;
    }
  | {
      readonly status: 'failed';
      readonly reason?: string;
      readonly key?: string;
      readonly generationId?: number;
    }
  | {
      readonly status: 'timedOut';
      readonly deadlineAt?: number;
      readonly key?: string;
      readonly missingKeys?: readonly string[];
    }
  | {
      readonly status: 'cancelled';
      readonly key?: string;
    }
  | {
      readonly status: 'disposed';
      readonly generationId?: number;
      readonly key?: string;
      readonly reason?: string;
    };

export interface DiReadinessRequirement<K = string> {
  readonly key: K;
  readonly optional?: boolean;
  readonly allowDegraded?: boolean;
  readonly expectedGenerationId?: number;
}

export type DiClosureReadinessResult<K = string> =
  | {
      readonly status: 'ready' | 'degraded';
      readonly outcomes: ReadonlyMap<K, DiReadinessOutcome>;
      readonly degradedKeys: readonly K[];
      readonly unavailableOptionalKeys: readonly K[];
    }
  | {
      readonly status: 'withdrawn' | 'superseded' | 'failed' | 'timedOut' | 'cancelled' | 'disposed';
      readonly blockingKey?: K;
      readonly outcome: DiReadinessOutcome;
      readonly outcomes: ReadonlyMap<K, DiReadinessOutcome>;
      readonly missingKeys: readonly K[];
    };
