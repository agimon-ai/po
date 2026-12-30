import type { Session } from '@agimon-ai/po-agent';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import type { Effect } from 'effect';

import type { TouchpointLedgerError } from '../../dataTypes/sessionErrors';

/**
 * `pending`: known undelivered, safe to send. `uncertain`: an attempt started and its result is unknown, so
 * the next attempt asks `lookup` first. `delivered` is terminal and is never sent again.
 */
export type TouchpointState = 'pending' | 'uncertain' | 'delivered';

export interface TouchpointRecord {
  readonly requestId: string;
  readonly kind: string;
  readonly payload: JsonValue;
  readonly state: TouchpointState;
  /** Delivery attempts started so far. */
  readonly attempts: number;
  readonly createdAt: number;
  /** Next armed retry, absent once delivered. */
  readonly nextAt?: number;
}

/** `retry`: the target definitely did not take it. `uncertain`: it may have. A failed effect counts as uncertain. */
export type TouchpointDeliveryOutcome = 'delivered' | 'retry' | 'uncertain';

/** Answer of the lookup-before-retry hook for an uncertain record. `unknown` defers without sending. */
export type TouchpointLookupResult = 'delivered' | 'absent' | 'unknown';

/** The document reads and commits the ledger needs from the session that owns it. */
export type TouchpointLedgerStorage = Pick<Session, 'commit' | 'snapshot'>;

export interface TouchpointLedgerOptions {
  readonly storage: TouchpointLedgerStorage;
  /** Unique per session on the host: scheduler keys are `<sessionKey>:<requestId>`. */
  readonly sessionKey: string;
  /** Sends one touchpoint. It must carry `record.requestId` so the target dedupes repeats. */
  readonly deliver: (record: TouchpointRecord) => Effect.Effect<TouchpointDeliveryOutcome, unknown>;
  /** Asked before re-sending an uncertain record, for example `InputAdmission.lookup`. Without it the record is re-sent. */
  readonly lookup?: (record: TouchpointRecord) => Effect.Effect<TouchpointLookupResult, unknown>;
  /** Defaults to 256. Oldest records are evicted first. */
  readonly maxEntries?: number;
  /** Defaults to 24 hours. Expired records are dropped and never retried. */
  readonly ttlMs?: number;
}

export interface TouchpointSubmission {
  readonly requestId: string;
  readonly kind: string;
  readonly payload: JsonValue;
}

export interface TouchpointLedgerShape {
  /**
   * Record a touchpoint once by request id and attempt it. A repeat submission of the same id returns the
   * stored record and never sends again. Retries are armed on the host LifecycleScheduler.
   */
  submit(request: TouchpointSubmission): Effect.Effect<TouchpointRecord, TouchpointLedgerError>;
  lookup(requestId: string): Effect.Effect<TouchpointRecord | undefined, TouchpointLedgerError>;
  /** Re-arm every unsettled record after a restart. Returns how many were armed. */
  readonly resume: Effect.Effect<number, TouchpointLedgerError>;
}
