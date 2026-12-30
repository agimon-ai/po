import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type {
  IntelligenceAuthorityContext,
  IntelligenceInspectionHandle,
  PoIntelligenceEngineService,
  PoIntelligenceService,
  PublicContributorDescriptor,
} from '@agimon-ai/po-core/intelligence';

import type { OperationalMember, OperationalReader, OperationalResult } from '../operationalContext';

export type IntelligenceNamespaceMember = OperationalMember | 'contributors' | 'contributor' | 'inspect';

export type IntelligenceNamespaceFailureCode =
  | 'cancelled'
  | 'namespace-inactive'
  | 'member-denied'
  | 'invalid-input'
  | 'service-unavailable'
  | 'engine-unavailable'
  | 'authority-unavailable'
  | 'authority-changed'
  | 'handle-not-found'
  | 'stale-handle'
  | 'expired-handle'
  | 'cross-partition-access'
  | 'contributor-inactive'
  | 'undeclared-inspection'
  | 'call-limit-exceeded'
  | 'inspection-failed';

export interface IntelligenceNamespaceLimits {
  /** Maximum number of contributor descriptors returned per page. */
  readonly maxContributors: number;
  /** Maximum number of declared inspections kept per contributor descriptor. */
  readonly maxDeclaredInspections: number;
  /** Maximum number of characters kept for any string value. */
  readonly maxStringLength: number;
  /** Maximum nesting depth for detached inspection payloads and arguments. */
  readonly maxDepth: number;
  /** Maximum number of visited nodes when detaching inspection payloads and arguments. */
  readonly maxNodes: number;
  /** Maximum array length kept in detached inspection payloads. */
  readonly maxArrayLength: number;
  /** Maximum serialized UTF-8 byte length for detached inspection payloads. */
  readonly maxBytes: number;
  /** Maximum inspection calls allowed per opaque handle within one codemode run. */
  readonly maxCallsPerHandle: number;
}

export interface IntelligenceNamespaceOptions {
  readonly readOperational?: OperationalReader;
  /**
   * Optional fixed session id. When omitted, every call checks the live authority's session
   * against the codemode run instead, so mounting never resolves authority.
   */
  readonly sessionId?: string;
  /** Resolves the live session-scoped public intelligence service on every call. */
  readonly resolveIntelligence: () => PoIntelligenceService | undefined;
  /** Resolves the live host-bound intelligence engine service on every call. */
  readonly resolveEngine?: () => PoIntelligenceEngineService | undefined;
  /** Resolves the current immutable, host-verified authority context on every call. */
  readonly resolveAuthority: () => IntelligenceAuthorityContext | undefined;
  /**
   * Resolves an opaque handle id to its current live handle for the active authority.
   * Returning undefined rejects the lookup as missing/stale.
   */
  readonly resolveHandle?: (
    handleId: string,
    authority: IntelligenceAuthorityContext,
  ) => IntelligenceInspectionHandle | undefined;
  /** Optional clock override returning an ISO-8601 UTC timestamp. */
  readonly now?: () => string;
  /** Optional live lifecycle predicate evaluated on every call (including captured closures). */
  readonly isActive?: () => boolean;
  /** Optional live member authorization gate evaluated on every call (including captured closures). */
  readonly isAllowed?: (member: IntelligenceNamespaceMember, run?: PoCodemodeRun) => boolean;
  /** Optional output and call bounds; clamped to hard safety ceilings. */
  readonly limits?: Partial<IntelligenceNamespaceLimits>;
}

export interface MountIntelligenceNamespaceOptions extends IntelligenceNamespaceOptions {
  /** Source identifier passed to `codemode.register(source, namespace)`. */
  readonly source?: string;
}

export interface IntelligenceContributorsInput {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface IntelligenceContributorPage {
  readonly contributors: readonly PublicContributorDescriptor[];
  readonly total: number;
  readonly truncated: boolean;
  readonly nextCursor?: string;
  readonly checkedAt: string;
}

export interface IntelligenceContributorLookupResult {
  readonly found: boolean;
  readonly contributor?: PublicContributorDescriptor;
  readonly truncated?: boolean;
  readonly checkedAt: string;
}

export interface IntelligenceInspectInput {
  readonly handleId: string;
  readonly args?: Record<string, unknown>;
}

export interface IntelligenceInspectionLookupResult {
  readonly ok: boolean;
  readonly handleId: string;
  readonly data?: unknown;
  readonly truncated?: boolean;
  readonly error?: string;
  readonly code?: IntelligenceNamespaceFailureCode;
  readonly checkedAt: string;
}

export interface IntelligenceNamespaceApi {
  context(): Promise<OperationalResult>;
  objectives(): Promise<OperationalResult>;
  routines(): Promise<OperationalResult>;
  blockers(): Promise<OperationalResult>;
  dependencies(): Promise<OperationalResult>;
  health(): Promise<OperationalResult>;
  related(input: { id: string }): Promise<OperationalResult>;
  explain(input: { id: string }): Promise<OperationalResult>;

  contributors(input?: IntelligenceContributorsInput): Promise<IntelligenceContributorPage>;
  contributor(id: string): Promise<IntelligenceContributorLookupResult>;
  inspect(input: IntelligenceInspectInput): Promise<IntelligenceInspectionLookupResult>;
}
