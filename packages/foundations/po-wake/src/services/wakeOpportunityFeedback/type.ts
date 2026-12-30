import type { WakeOpportunityFeedbackRecord, WakeOpportunityFeedbackState } from '../../schemas/wakeOpportunity';
import type { WakeOwner } from '../wakeDeadlines/type';

export interface WakeOpportunityFeedbackOpportunityView {
  readonly itemId: string;
  readonly ownerPrincipal: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly status: string;
  readonly expiresAt: number | null;
}

export interface SubmitWakeOpportunityFeedbackInput {
  readonly owner: WakeOwner;
  readonly requestId: string;
  readonly itemId: string;
  readonly itemRevision: string;
  readonly evidenceRevision: string;
  readonly verifiedOwner: string;
  readonly assistant: string;
  readonly note: string;
  readonly now: number;
  readonly feedbackId?: string;
}

export type SubmitWakeOpportunityFeedbackResult =
  | { readonly status: 'submitted' | 'replayed'; readonly record: WakeOpportunityFeedbackRecord }
  | {
      readonly status: 'invalid_request' | 'not_found' | 'forbidden_owner' | 'stale_revision' | 'idempotency_conflict';
      readonly error?: string;
      readonly record?: WakeOpportunityFeedbackRecord;
    };

export interface TransitionWakeOpportunityFeedbackInput {
  readonly owner: WakeOwner;
  readonly feedbackId: string;
  readonly expectedState: WakeOpportunityFeedbackState;
  readonly nextState: WakeOpportunityFeedbackState;
  readonly callerPrincipal: string;
  readonly actor: string;
  readonly now: number;
  readonly reason?: string;
}

export type TransitionWakeOpportunityFeedbackResult =
  | { readonly status: 'transitioned'; readonly record: WakeOpportunityFeedbackRecord }
  | {
      readonly status:
        | 'not_found'
        | 'forbidden_owner'
        | 'state_conflict'
        | 'invalid_transition'
        | 'history_limit_reached'
        | 'invalid_reason';
      readonly record?: WakeOpportunityFeedbackRecord;
    };

export interface WakeOpportunityFeedbackStore {
  getById(owner: WakeOwner, feedbackId: string): Promise<WakeOpportunityFeedbackRecord | undefined>;
  getByRequestId(owner: WakeOwner, requestId: string): Promise<WakeOpportunityFeedbackRecord | undefined>;
  listForItem(owner: WakeOwner, itemId: string): Promise<WakeOpportunityFeedbackRecord[]>;
  listAll(owner: WakeOwner): Promise<WakeOpportunityFeedbackRecord[]>;
  insert(owner: WakeOwner, record: WakeOpportunityFeedbackRecord): Promise<void>;
  update(owner: WakeOwner, record: WakeOpportunityFeedbackRecord): Promise<void>;
  purgeSession(sessionId: string): Promise<void>;
}

export interface WakeOpportunityFeedbackServiceOptions {
  readonly store?: WakeOpportunityFeedbackStore;
  /** Looks up the authoritative opportunity revision/owner for binding and reauthorization. */
  readonly resolveOpportunity?: (
    owner: WakeOwner,
    itemId: string,
  ) => Promise<WakeOpportunityFeedbackOpportunityView | undefined>;
  readonly generateId?: () => string;
}

export interface WakeOpportunityFeedbackService {
  submit(input: SubmitWakeOpportunityFeedbackInput): Promise<SubmitWakeOpportunityFeedbackResult>;
  transition(input: TransitionWakeOpportunityFeedbackInput): Promise<TransitionWakeOpportunityFeedbackResult>;
  get(
    owner: WakeOwner,
    feedbackId: string,
    callerPrincipal: string,
  ): Promise<
    | { readonly status: 'ok'; readonly record: WakeOpportunityFeedbackRecord }
    | { readonly status: 'not_found' | 'forbidden_owner' }
  >;
  listForItem(
    owner: WakeOwner,
    itemId: string,
    callerPrincipal: string,
  ): Promise<
    | { readonly status: 'ok'; readonly records: readonly WakeOpportunityFeedbackRecord[] }
    | { readonly status: 'forbidden_owner' }
  >;
  listUnresolved(owner: WakeOwner, callerPrincipal: string): Promise<readonly WakeOpportunityFeedbackRecord[]>;
}
