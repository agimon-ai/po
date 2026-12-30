import {
  OPPORTUNITY_RETRY_FAILURE_CLASSES,
  type AdmissionIdempotencyKeyInput,
  type CanonicalOpportunityInput,
  type OpportunityEntityRef,
  type OpportunityIdentity,
  type OpportunityIdentityInput,
  type OpportunityItemIdInput,
  type OpportunityRetryDecision,
  type OpportunityRetryFailureClass,
  type OpportunityRetryPlanInput,
  type OpportunityRetryScheduled,
  type OpportunityRetryStopReason,
  type OpportunityRetryStopped,
  type OpportunityWindow,
} from './type';

export {
  OPPORTUNITY_RETRY_FAILURE_CLASSES,
  type AdmissionIdempotencyKeyInput,
  type CanonicalOpportunityInput,
  type OpportunityEntityRef,
  type OpportunityIdentity,
  type OpportunityIdentityInput,
  type OpportunityItemIdInput,
  type OpportunityRetryDecision,
  type OpportunityRetryFailureClass,
  type OpportunityRetryPlanInput,
  type OpportunityRetryScheduled,
  type OpportunityRetryStopReason,
  type OpportunityRetryStopped,
  type OpportunityWindow,
};

/** Bounded transient retry backoff delays: 1m, 5m, 15m. */
export const RETRY_BACKOFF_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000] as const;
export const MAX_TRANSIENT_RETRIES = 3;
export const DEFAULT_RETRY_JITTER_RATIO = 0.2;

const OPPORTUNITY_KEY_DOMAIN = 'po-wake-opportunity-key';
const ITEM_ID_DOMAIN = 'po-wake-item-id';
const ADMISSION_KEY_DOMAIN = 'po-wake-admission-key';
const IDENTITY_SCHEMA_VERSION = 1;

const textEncoder = new TextEncoder();

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function assertIdentifier(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value || hasControlChar(value)) {
    throw new RangeError(`Invalid ${label}: must be a non-empty trimmed string without control characters`);
  }
  return value;
}

function normalizeWindowBound(value: string | number, label: string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Invalid ${label}: must be a finite timestamp`);
    }
    return value;
  }
  const trimmed = assertIdentifier(value, label);
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new RangeError(`Invalid ${label}: must be a valid date string or finite timestamp`);
  }
  return parsed;
}

function canonicalizeWindow(window: OpportunityWindow): readonly [number, number | null] {
  if (!window || typeof window !== 'object') {
    throw new RangeError('Invalid window: expected an object with start');
  }
  const start = normalizeWindowBound(window.start, 'window.start');
  if (window.end === undefined) {
    return [start, null];
  }
  const end = normalizeWindowBound(window.end, 'window.end');
  if (end < start) {
    throw new RangeError('Invalid window: end must be greater than or equal to start');
  }
  return [start, end];
}

function canonicalizeEntityIds(entityIds: readonly OpportunityEntityRef[]): readonly (readonly [string, string])[] {
  if (!Array.isArray(entityIds) || entityIds.length === 0) {
    throw new RangeError('Invalid entityIds: must contain at least one explicit entity reference');
  }
  const seen = new Set<string>();
  const tuples: [string, string][] = [];
  for (let i = 0; i < entityIds.length; i += 1) {
    const entry = entityIds[i];
    if (!entry || typeof entry !== 'object') {
      throw new RangeError(`Invalid entityIds[${i}]: expected an object with namespace and id`);
    }
    const namespace = assertIdentifier(entry.namespace, `entityIds[${i}].namespace`);
    const id = assertIdentifier(entry.id, `entityIds[${i}].id`);
    const dedupKey = JSON.stringify([namespace, id]);
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      tuples.push([namespace, id]);
    }
  }
  tuples.sort((a, b) => {
    if (a[0] !== b[0]) return a[0] < b[0] ? -1 : 1;
    if (a[1] !== b[1]) return a[1] < b[1] ? -1 : 1;
    return 0;
  });
  return tuples;
}

async function sha256Hex(payload: readonly unknown[]): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', textEncoder.encode(JSON.stringify(payload)));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/**
 * Derives the canonical opaque opportunity key from verified audience partition,
 * explicit entity IDs, normalized time window, and proposed outcome.
 * Uses only explicit structural fields; extra runtime properties are ignored.
 */
export async function deriveCanonicalOpportunityKey(input: CanonicalOpportunityInput): Promise<string> {
  const sessionId = assertIdentifier(input.sessionId, 'sessionId');
  const partitionKey = assertIdentifier(input.partitionKey, 'partitionKey');
  const entityIds = canonicalizeEntityIds(input.entityIds);
  const window = canonicalizeWindow(input.window);
  const proposedOutcome = assertIdentifier(input.proposedOutcome, 'proposedOutcome');
  const digest = await sha256Hex([
    OPPORTUNITY_KEY_DOMAIN,
    IDENTITY_SCHEMA_VERSION,
    sessionId,
    partitionKey,
    entityIds,
    window,
    proposedOutcome,
  ]);
  return `opp_${digest}`;
}

/**
 * Derives the opaque item ID for a specific opportunity key and evidence revision.
 */
export async function deriveOpportunityItemId(input: OpportunityItemIdInput): Promise<string> {
  const sessionId = assertIdentifier(input.sessionId, 'sessionId');
  const partitionKey = assertIdentifier(input.partitionKey, 'partitionKey');
  const opportunityKey = assertIdentifier(input.opportunityKey, 'opportunityKey');
  const evidenceRevision = assertIdentifier(input.evidenceRevision, 'evidenceRevision');
  const digest = await sha256Hex([
    ITEM_ID_DOMAIN,
    IDENTITY_SCHEMA_VERSION,
    sessionId,
    partitionKey,
    opportunityKey,
    evidenceRevision,
  ]);
  return `item_${digest}`;
}

/**
 * Derives the opaque admission idempotency key for a specific item revision and partition.
 */
export async function deriveAdmissionIdempotencyKey(input: AdmissionIdempotencyKeyInput): Promise<string> {
  const partitionKey = assertIdentifier(input.partitionKey, 'partitionKey');
  const itemId = assertIdentifier(input.itemId, 'itemId');
  const evidenceRevision = assertIdentifier(input.evidenceRevision, 'evidenceRevision');
  const digest = await sha256Hex([
    ADMISSION_KEY_DOMAIN,
    IDENTITY_SCHEMA_VERSION,
    partitionKey,
    itemId,
    evidenceRevision,
  ]);
  return `adm_${digest}`;
}

/**
 * Derives the complete opaque identity tuple for a durable wake opportunity record.
 */
export async function deriveOpportunityIdentity(input: OpportunityIdentityInput): Promise<OpportunityIdentity> {
  const partitionKey = assertIdentifier(input.partitionKey, 'partitionKey');
  const evidenceRevision = assertIdentifier(input.evidenceRevision, 'evidenceRevision');
  const opportunityKey = await deriveCanonicalOpportunityKey(input);
  const itemId = await deriveOpportunityItemId({
    sessionId: input.sessionId,
    partitionKey,
    opportunityKey,
    evidenceRevision,
  });
  const idempotencyKey = await deriveAdmissionIdempotencyKey({
    partitionKey,
    itemId,
    evidenceRevision,
  });
  return {
    partitionKey,
    opportunityKey,
    itemId,
    evidenceRevision,
    idempotencyKey,
  };
}

/**
 * Only transient failures may be retried; revocation, invalid authority, and
 * permanent schema violations are terminal.
 */
export function isRetryableFailureClass(failureClass: OpportunityRetryFailureClass): boolean {
  return failureClass === 'transient';
}

/**
 * Computes the next bounded retry decision for an opportunity revision using
 * 1m, 5m, 15m backoff with injected symmetric jitter, stopping at max retries
 * or opportunity expiry.
 */
export function planOpportunityRetry(input: OpportunityRetryPlanInput): OpportunityRetryDecision {
  const { failureClass, attemptCount, now, expiresAt, jitter } = input;
  const maxRetries = input.maxRetries ?? MAX_TRANSIENT_RETRIES;
  const jitterRatio = input.jitterRatio ?? DEFAULT_RETRY_JITTER_RATIO;

  if (!OPPORTUNITY_RETRY_FAILURE_CLASSES.includes(failureClass)) {
    throw new RangeError(`Invalid failureClass: ${String(failureClass)}`);
  }
  if (!Number.isInteger(attemptCount) || attemptCount < 0) {
    throw new RangeError('Invalid attemptCount: must be a non-negative integer');
  }
  if (!Number.isFinite(now)) {
    throw new RangeError('Invalid now: must be a finite timestamp');
  }
  if (!Number.isFinite(expiresAt)) {
    throw new RangeError('Invalid expiresAt: must be a finite timestamp');
  }
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError('Invalid maxRetries: must be a non-negative integer');
  }
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio >= 1) {
    throw new RangeError('Invalid jitterRatio: must be a finite number in [0, 1)');
  }
  if (typeof jitter !== 'function') {
    throw new RangeError('Invalid jitter: must be an injected function returning a number in [0, 1]');
  }

  if (!isRetryableFailureClass(failureClass)) {
    return {
      retry: false,
      reason: 'non_retryable',
      failureClass,
      nextAttemptCount: attemptCount,
    };
  }

  if (attemptCount >= maxRetries) {
    return {
      retry: false,
      reason: 'exhausted',
      failureClass,
      nextAttemptCount: attemptCount,
    };
  }

  if (now >= expiresAt) {
    return {
      retry: false,
      reason: 'expired',
      failureClass,
      nextAttemptCount: attemptCount,
    };
  }

  const jitterSample = jitter();
  if (!Number.isFinite(jitterSample) || jitterSample < 0 || jitterSample > 1) {
    throw new RangeError('Invalid jitter sample: must be a finite number in [0, 1]');
  }

  const backoffIndex = Math.min(attemptCount, RETRY_BACKOFF_DELAYS_MS.length - 1);
  const baseDelayMs =
    RETRY_BACKOFF_DELAYS_MS[backoffIndex] ?? RETRY_BACKOFF_DELAYS_MS[RETRY_BACKOFF_DELAYS_MS.length - 1];
  const jitterMs = Math.round(baseDelayMs * jitterRatio * (jitterSample * 2 - 1));
  const delayMs = Math.max(1, baseDelayMs + jitterMs);
  const nextAttemptAt = now + delayMs;

  if (nextAttemptAt >= expiresAt) {
    return {
      retry: false,
      reason: 'expired',
      failureClass,
      nextAttemptCount: attemptCount,
    };
  }

  return {
    retry: true,
    failureClass: 'transient',
    attemptCount: attemptCount + 1,
    baseDelayMs,
    jitterMs,
    delayMs,
    nextAttemptAt,
  };
}
