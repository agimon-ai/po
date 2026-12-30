import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';

// Explicit undefined is distinct from null and a missing property. Arrays preserve semantic order.
function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
    return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (typeof value !== 'object' || ![null, Object.prototype].includes(Object.getPrototypeOf(value)))
    throw new TypeError('Expected a plain resource value.');
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical((value as Record<string, unknown>)[key]))
      .join(',') +
    '}'
  );
}

/** Stable content identity, not an authority token. Never log hashes of sensitive fields. */
export function fingerprint(value: unknown): string {
  return bytesToHex(sha256(new TextEncoder().encode(canonical(value))));
}

export interface Version {
  readonly hash: string;
  readonly revision: number;
  /** Supplied by a trusted event source only. Matching an expected effect proves no authorship. */
  readonly actor?: string;
}
export type Observation = ReadonlyMap<string, Version>;
export interface Proposal {
  readonly id: string;
  readonly actor: string;
  readonly intent: number;
  readonly base: Observation;
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  /** Every write must have a predicted hash to skip an idempotent operation. */
  readonly expected?: ReadonlyMap<string, string>;
}
export type Decision = 'ready' | 'satisfied' | 'superseded' | 'conflict' | 'busy' | 'duplicate';
export type Outcome = 'confirmed' | 'rejected' | 'unknown';

/** One bounded editing/observation scope. Publish complete frames in order, not partial deltas. */
export class Reconciler {
  #revision = 0;
  #current: Observation = new Map();
  readonly #pending = new Map<string, Proposal>();
  readonly #ledger = new Map<string, { actor: string; outcome: Outcome | 'dispatched' }>();

  /** Keys absent in a new frame cease to exist. Reappearance gets a fresh version even for equal content. */
  observe(resources: ReadonlyMap<string, string>, actor?: string): Observation {
    const next = new Map<string, Version>();
    for (const [key, hash] of resources) {
      const prior = this.#current.get(key);
      next.set(key, prior?.hash === hash ? prior : Object.freeze({ hash, revision: ++this.#revision, actor }));
    }
    this.#current = next;
    return next;
  }

  check(op: Proposal, intent: number): Decision {
    if (intent !== op.intent) return 'superseded';
    if (this.#ledger.has(op.id)) return 'duplicate';
    const dependencies = new Set([...op.reads, ...op.writes]);
    for (const other of this.#pending.values()) {
      if (other.writes.some((key) => dependencies.has(key)) || op.writes.some((key) => other.reads.includes(key)))
        return 'busy';
    }
    // Immutable versions act as local capabilities. A frame from another scope cannot match by coincidence.
    const same = (key: string) => op.base.has(key) && op.base.get(key) === this.#current.get(key);
    if (!op.reads.every(same)) return 'conflict';
    if (
      op.writes.length &&
      op.expected &&
      op.writes.every(
        (key) => op.base.has(key) && this.#current.has(key) && op.expected!.get(key) === this.#current.get(key)!.hash,
      )
    )
      return 'satisfied';
    return op.writes.every(same) ? 'ready' : 'conflict';
  }

  /** Reserve immediately before dispatch, without an await between validation and reservation. */
  begin(op: Proposal, intent: number): Decision {
    const decision = this.check(op, intent);
    if (decision === 'ready') {
      this.#pending.set(op.id, { ...op, reads: [...op.reads], writes: [...op.writes] });
      this.#ledger.set(op.id, { actor: op.actor, outcome: 'dispatched' });
    }
    return decision;
  }

  /** Unknown writes retain their reservation. Only explicit reconciliation may release them. */
  settle(id: string, outcome: Outcome): void {
    const op = this.#pending.get(id);
    if (!op) throw new Error('No such pending operation.');
    this.#ledger.set(id, { actor: op.actor, outcome });
    if (outcome === 'unknown') return;
    this.#pending.delete(id);
    if (outcome === 'confirmed') {
      // Invalidate earlier proposals even before another observation arrives. Do not invent a new value.
      const next = new Map(this.#current);
      for (const key of op.writes) next.delete(key);
      this.#current = next;
    }
  }

  receipt(id: string) {
    return this.#ledger.get(id);
  }
}

type Rejection = 'conflict' | 'withheld' | 'cancelled_before_dispatch';
type Disposition = Rejection | 'joined' | 'reserved';
type Delivery = 'sent' | 'unknown' | 'unsent' | 'satisfied';
type Reservation<T> = { kind: 'reserved' | 'joined'; operationId: string; result: Promise<T> } | { kind: 'withheld' };
interface OperationStatus {
  delivery?: Delivery;
  verified: boolean;
  dispatched: boolean;
}
interface Operation<T> {
  operationId: string;
  identity: string;
  fence: string;
  status: OperationStatus;
  result: Promise<T>;
  resolve: (result: T) => void;
}

/** One ledger per ownership lifetime. Retired receipts remain addressable only by operation ID. */
export class OperationLedger<T> {
  readonly #selections = new Map<string, Disposition | undefined>();
  readonly #operations = new Map<string, Operation<T>>();
  readonly #fences = new Map<string, Operation<T>>();

  select(): string {
    const id = crypto.randomUUID();
    this.#selections.set(id, undefined);
    return id;
  }
  disposition(selectionId: string): Disposition | undefined {
    return this.#selections.get(selectionId);
  }
  #pending(id: string): boolean {
    return this.#selections.has(id) && this.disposition(id) === undefined;
  }
  reject(selectionId: string, reason: Rejection): boolean {
    if (!this.#pending(selectionId)) return false;
    this.#selections.set(selectionId, reason);
    return true;
  }
  blocked(fence: string): boolean {
    return this.#fences.has(fence);
  }
  reserve(selectionId: string, identity: string, fence: string): Reservation<T> {
    if (!this.#pending(selectionId)) return { kind: 'withheld' };
    const existing = this.#fences.get(fence);
    if (existing) {
      if (existing.identity !== identity) {
        this.reject(selectionId, 'withheld');
        return { kind: 'withheld' };
      }
      this.#selections.set(selectionId, 'joined');
      return { kind: 'joined', operationId: existing.operationId, result: existing.result };
    }
    const operationId = crypto.randomUUID();
    let resolve!: (result: T) => void;
    const result = new Promise<T>((accept) => {
      resolve = accept;
    });
    const operation = { operationId, identity, fence, result, resolve, status: { verified: false, dispatched: false } };
    this.#operations.set(operationId, operation);
    this.#fences.set(fence, operation);
    this.#selections.set(selectionId, 'reserved');
    return { kind: 'reserved', operationId, result };
  }
  status(operationId: string): OperationStatus | undefined {
    const operation = this.#operations.get(operationId);
    return operation && { ...operation.status };
  }
  dispatch(operationId: string): boolean {
    const status = this.#operations.get(operationId)?.status;
    if (!status || status.dispatched || status.delivery) return false;
    status.dispatched = true;
    return true;
  }
  settle(operationId: string, delivery: Delivery, result: T): boolean {
    const operation = this.#operations.get(operationId);
    if (!operation || operation.status.delivery) return false;
    operation.status.delivery = delivery;
    if (delivery === 'unsent') this.#fences.delete(operation.fence);
    operation.resolve(result);
    return true;
  }
  /** Retire only a known delivery's deduplication window. This is not proof of the effect. */
  retireDelivery(operationId: string): boolean {
    const operation = this.#operations.get(operationId);
    if (!operation || operation.status.delivery !== 'sent' || this.#fences.get(operation.fence) !== operation)
      return false;
    return this.#fences.delete(operation.fence);
  }
  verify(operationId: string): boolean {
    const operation = this.#operations.get(operationId);
    if (!operation?.status.delivery || operation.status.verified) return false;
    operation.status.verified = true;
    if (this.#fences.get(operation.fence) === operation) this.#fences.delete(operation.fence);
    return true;
  }
}
