import type { WakeOwner } from '../wakeDeadlines/type';
import type { DispositionResult, WakeOpportunityStore } from '../wakeOpportunityStore/type';

export type WakeDispositionActorKind = 'owner' | 'agent' | 'assistant' | 'service' | 'system';

/**
 * Verified caller identity resolved exclusively by a trusted backend boundary.
 * Never constructed from caller-supplied request bodies, headers, or tool arguments.
 */
export interface VerifiedWakeDispositionCaller {
  readonly actorKind: WakeDispositionActorKind;
  readonly issuer: string;
  readonly subject: string;
  /** Must be strictly `true` when authentication and issuer+subject verification succeeded. */
  readonly verified: boolean;
}

/**
 * Trusted backend resolver returning the verified caller identity for the current call,
 * or `undefined` when unauthenticated or verification failed.
 */
export type WakeDispositionCallerResolver = () =>
  | Promise<VerifiedWakeDispositionCaller | undefined>
  | VerifiedWakeDispositionCaller
  | undefined;

export interface DismissRequest {
  readonly itemId: string;
  readonly expectedRevision: string;
  readonly requestId: string;
}

export interface SnoozeRequest {
  readonly itemId: string;
  readonly expectedRevision: string;
  readonly until: number;
  readonly requestId: string;
}

export type WakeDispositionAuthFailureStatus =
  | 'unauthenticated'
  | 'forbidden_agent'
  | 'forbidden_owner'
  | 'caller_principal_rejected'
  | 'invalid_request';

export type WakeDispositionBoundaryResult =
  | DispositionResult
  | {
      readonly status: WakeDispositionAuthFailureStatus;
    };

export interface WakeDispositionsServiceOptions {
  readonly owner: WakeOwner;
  readonly store: Pick<WakeOpportunityStore, 'dismiss' | 'snooze'>;
  readonly resolveCaller: WakeDispositionCallerResolver;
  readonly now: () => number;
}

export interface WakeDispositionsService {
  dismiss(request: DismissRequest): Promise<WakeDispositionBoundaryResult>;
  snooze(request: SnoozeRequest): Promise<WakeDispositionBoundaryResult>;
}
