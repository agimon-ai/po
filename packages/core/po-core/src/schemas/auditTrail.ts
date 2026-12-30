import type { PoApiCaller } from './packageApiCaller';
import { defineServiceContract } from './serverScope';

/** Actions recorded for committed mutations on audited resources. */
export type AuditAction = 'create' | 'update' | 'delete' | 'move' | 'copy' | 'trash' | 'restore' | 'cancel';

/** Canonical reference to a committed resource after provider admission and normalization. */
export interface AuditResourceRef {
  readonly kind: string;
  readonly scope: string;
  readonly id: string;
}

/** Input passed to audit resource providers for canonicalization and classification. */
export interface AuditResourceInput {
  readonly kind: string;
  readonly path?: string;
  readonly id?: string;
  readonly scope?: string;
  readonly space?: string;
}

/** Resource-owning provider that canonicalizes admitted targets and checks current read access. */
export interface AuditResourceProvider {
  readonly kind: string;
  canonicalize(input: AuditResourceInput): Promise<AuditResourceRef | undefined>;
  canRead(ref: AuditResourceRef): Promise<boolean>;
}

/** Session-scoped registry for resource providers. */
export interface AuditResourceRegistry {
  /** Registers a provider and returns an unregister callback. */
  register(provider: AuditResourceProvider): () => void;
}

/** Discriminated actor attribution recorded at commit time. */
export type AuditActorRef =
  | {
      readonly kind: 'assistant';
      readonly sessionId: string;
      readonly parentSessionId?: string;
      readonly runId?: string;
      readonly agent?: string;
      readonly profileRef?: string;
      readonly trusted?: boolean;
    }
  | {
      readonly kind: 'human';
      readonly profileId: string;
    }
  | {
      readonly kind: 'system';
      readonly service: string;
    }
  | {
      readonly kind: 'unknown';
    };

/** One persisted audit history entry containing compact references only. */
export interface AuditEntry {
  readonly entryId: string;
  readonly resource: AuditResourceRef;
  readonly previousResource?: AuditResourceRef;
  readonly actor: AuditActorRef;
  readonly action: AuditAction;
  readonly producer: string;
  readonly occurredAt: number;
  readonly revisionRef?: string;
  readonly turnRef?: string;
}

/**
 * Trusted producer report for a mutation that has already committed.
 *
 * Omitted `caller` attributes the mutation to the assistant. Passing `null`
 * indicates an unverified HTTP origin (for HTTP routes, pass
 * `poApiCallerFrom(headers) ?? null`).
 *
 * For automatic file path classification, pass `{ kind: 'file', path: absolutePath }`;
 * the audit trail service queries artifact, host, and workspace providers in order.
 */
export interface CommittedAuditMutation {
  readonly resource: AuditResourceInput;
  readonly previousResource?: AuditResourceInput;
  readonly action: AuditAction;
  readonly producer: string;
  readonly mutationKey?: string;
  readonly revisionRef?: string;
  readonly turnRef?: string;
  readonly caller?: PoApiCaller | null;
  readonly systemService?: string;
}

/** Authorized query for resource mutation history. */
export interface AuditHistoryQuery {
  readonly resource: AuditResourceInput;
  readonly limit?: number;
  readonly cursor?: string;
  readonly includeLineage?: boolean;
  readonly excludeSelf?: boolean;
}

/** Page of audit entries returned by the service or store. */
export interface AuditHistoryPage {
  readonly entries: readonly AuditEntry[];
  readonly cursor?: string;
  readonly degraded?: boolean;
}

/** Session-scoped audit trail service used by trusted producers and read-only inquiry. */
export interface AuditTrailService {
  recordCommitted(input: CommittedAuditMutation): Promise<void>;
  history(input: AuditHistoryQuery): Promise<AuditHistoryPage>;
  /** Optional short-lived editor hints, refilled from one bounded page on a miss. */
  recent?(resource: AuditResourceInput): Promise<AuditHistoryPage>;
}

/** Store-level mutation record scoped to a derived partition and mutation key. */
export type AuditStoreMutation = AuditEntry & {
  readonly partition: string;
  readonly mutationKey: string;
};

/** Store-level history query scoped to a derived partition and canonical resource. */
export interface AuditStoreQuery {
  readonly partition: string;
  readonly resource: AuditResourceRef;
  readonly limit: number;
  readonly cursor?: string;
}

/** Host-scoped persistence capability for compact audit trail records. */
export interface AuditStore {
  append(input: AuditStoreMutation): Promise<void>;
  history(input: AuditStoreQuery): Promise<AuditHistoryPage>;
  /** Bounded advisory window only. Never substitutes for an explicit history read. */
  recent?(input: AuditStoreQuery): Promise<AuditHistoryPage>;
}

export const PO_AUDIT_RESOURCE_SERVICE = 'po/audit-resource';
export const PO_AUDIT_RESOURCE_CONTRACT = defineServiceContract<AuditResourceRegistry>()(PO_AUDIT_RESOURCE_SERVICE, {
  scope: 'session',
  description: 'Register audit resource providers for canonicalization and read-access checks.',
});

export const PO_AUDIT_TRAIL_SERVICE = 'po/audit-trail';
export const PO_AUDIT_TRAIL_CONTRACT = defineServiceContract<AuditTrailService>()(PO_AUDIT_TRAIL_SERVICE, {
  scope: 'session',
  description: 'Record committed resource mutations and query authorized audit history.',
});

export const PO_AUDIT_STORE_SERVICE = 'po/audit-store';
export const PO_AUDIT_STORE_CONTRACT = defineServiceContract<AuditStore>()(PO_AUDIT_STORE_SERVICE, {
  scope: 'host',
  description: 'Persist and query compact, partitioned audit trail entries.',
});
