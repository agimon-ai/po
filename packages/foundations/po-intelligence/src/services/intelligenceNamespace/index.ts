import type {
  PoCodemodeNamespace,
  PoCodemodeRegistration,
  PoCodemodeRun,
  PoCodemodeService,
} from '@agimon-ai/po-core/codemode';
import {
  PO_INTELLIGENCE_SERVICE,
  type DeclaredInspectionSummary,
  type IntelligenceAuthorityContext,
  type IntelligenceContributionKind,
  type PoIntelligenceService,
  type PublicContributorDescriptor,
} from '@agimon-ai/po-core/intelligence';

import { IntelligenceAuthorityError } from '../../dataTypes/authorityErrors';
import { IntelligenceNamespaceError } from '../../dataTypes/intelligenceNamespaceErrors';
import { assertInspectionHandleAuthority, sameAuthorityPartition, sha256Hex } from '../authority';
import type { OperationalMember } from '../operationalContext';
import type {
  IntelligenceContributorLookupResult,
  IntelligenceContributorPage,
  IntelligenceContributorsInput,
  IntelligenceInspectInput,
  IntelligenceInspectionLookupResult,
  IntelligenceNamespaceApi,
  IntelligenceNamespaceFailureCode,
  IntelligenceNamespaceLimits,
  IntelligenceNamespaceMember,
  IntelligenceNamespaceOptions,
  MountIntelligenceNamespaceOptions,
} from './types';

export type {
  IntelligenceContributorLookupResult,
  IntelligenceContributorPage,
  IntelligenceContributorsInput,
  IntelligenceInspectInput,
  IntelligenceInspectionLookupResult,
  IntelligenceNamespaceApi,
  IntelligenceNamespaceFailureCode,
  IntelligenceNamespaceLimits,
  IntelligenceNamespaceMember,
  IntelligenceNamespaceOptions,
  MountIntelligenceNamespaceOptions,
} from './types';

export const INTELLIGENCE_NAMESPACE_NAME = 'intelligence';
export const INTELLIGENCE_NAMESPACE_GUIDE = 'codemode-how-to-intelligence';
export const INTELLIGENCE_NAMESPACE_DEFAULT_SOURCE = '@agimon-ai/po-intelligence';

export const DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS: IntelligenceNamespaceLimits = Object.freeze({
  maxContributors: 50,
  maxDeclaredInspections: 16,
  maxStringLength: 512,
  maxDepth: 6,
  maxNodes: 256,
  maxArrayLength: 64,
  maxBytes: 16_384,
  maxCallsPerHandle: 8,
});

const HARD_CEILING_LIMITS: IntelligenceNamespaceLimits = Object.freeze({
  maxContributors: 200,
  maxDeclaredInspections: 32,
  maxStringLength: 2_048,
  maxDepth: 10,
  maxNodes: 1_000,
  maxArrayLength: 200,
  maxBytes: 65_536,
  maxCallsPerHandle: 32,
});

const MAX_HANDLE_ID_LENGTH = 256;
const MAX_CONTRIBUTOR_ID_LENGTH = 256;
const CURSOR_PATTERN = /^[1-9]\d*:[a-f0-9]{64}$/u;
function contributorCursor(offset: number, auth: IntelligenceAuthorityContext) {
  return (
    String(offset) +
    ':' +
    sha256Hex(JSON.stringify([auth.authorityFingerprint, auth.sessionGeneration, auth.partitionKey, offset]))
  );
}
const ALLOWED_CONTRIBUTORS_KEYS: readonly string[] = Object.freeze(['limit', 'cursor']);
const ALLOWED_INSPECT_KEYS: readonly string[] = Object.freeze(['handleId', 'args']);
const FORBIDDEN_ARG_KEYS: readonly string[] = Object.freeze(['__proto__', 'constructor', 'prototype']);

export const INTELLIGENCE_NAMESPACE_DECLARATIONS = `declare namespace intelligence {
  interface OperationalRef { id:string; kind:string; key:string; revision?:number; }
  interface OperationalRecord { entity:OperationalRef; target?:OperationalRef; relation?:string; approved?:boolean; source:string; sourceRevision:number; observedAt:number; confidence:string; }
  interface OperationalCoverage { source:string; state:string; }
  interface OperationalResult { records:OperationalRecord[]; coverage:OperationalCoverage[]; due:number; activeBlockers:number; measurementGaps:number; recoveryDeadlines:string[]; truncated:boolean; }
  interface OperationalLookup { id:string; }
  /** Read session observations and coverage. */
  function context():Promise<OperationalResult>;
  /** Read objective and measurement references. */
  function objectives():Promise<OperationalResult>;
  /** Read routine obligations and bindings. */
  function routines():Promise<OperationalResult>;
  /** Read blocker links and recovery schedules. */
  function blockers():Promise<OperationalResult>;
  /** Read dependency links and handoffs. */
  function dependencies():Promise<OperationalResult>;
  /** Summarize due work, recovery and measurement gaps. */
  function health():Promise<OperationalResult>;
  /** Find links by session reference id. */
  function related(input:OperationalLookup):Promise<OperationalResult>;
  /** Show provenance and links for a session reference id. */
  function explain(input:OperationalLookup):Promise<OperationalResult>;
  interface DeclaredInspectionSummary {
    readonly namespace: string;
    readonly operation: string;
  }
  interface PublicContributorDescriptor {
    readonly id: string;
    readonly label: string;
    readonly version: string;
    readonly description: string;
    readonly families: readonly ('direction' | 'signal' | 'guidance' | 'opportunity' | 'suppression' | 'inspection')[];
    readonly requiredFor?: readonly string[];
    readonly supportsDelta?: boolean;
    readonly maxSignalCount?: number;
    readonly declaredInspections?: readonly DeclaredInspectionSummary[];
  }
  interface ContributorsInput {
    readonly limit?: number;
    readonly cursor?: string;
  }
  interface ContributorPage {
    readonly contributors: readonly PublicContributorDescriptor[];
    readonly total: number;
    readonly truncated: boolean;
    readonly nextCursor?: string;
    readonly checkedAt: string;
  }
  interface ContributorLookupResult {
    readonly found: boolean;
    readonly contributor?: PublicContributorDescriptor;
    readonly truncated?: boolean;
    readonly checkedAt: string;
  }
  interface InspectInput {
    readonly handleId: string;
    readonly args?: Record<string, unknown>;
  }
  interface InspectionLookupResult {
    readonly ok: boolean;
    readonly handleId: string;
    readonly data?: unknown;
    readonly truncated?: boolean;
    readonly error?: string;
    readonly code?: string;
    readonly checkedAt: string;
  }
  /** Lists bounded, detached public contributor metadata for the active session. */
  function contributors(input?: ContributorsInput): Promise<ContributorPage>;
  /** Looks up one contributor's detached public metadata by exact id. */
  function contributor(id: string): Promise<ContributorLookupResult>;
  /** Performs a read-only opaque-handle evidence lookup under live authority. */
  function inspect(input: InspectInput): Promise<InspectionLookupResult>;
}`;

function clampPositiveInt(value: number | undefined, fallback: number, ceiling: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const floored = Math.floor(value);
  if (floored < 1) return fallback;
  return Math.min(floored, ceiling);
}

function resolveLimits(overrides?: Partial<IntelligenceNamespaceLimits>): IntelligenceNamespaceLimits {
  return Object.freeze({
    maxContributors: clampPositiveInt(
      overrides?.maxContributors,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxContributors,
      HARD_CEILING_LIMITS.maxContributors,
    ),
    maxDeclaredInspections: clampPositiveInt(
      overrides?.maxDeclaredInspections,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxDeclaredInspections,
      HARD_CEILING_LIMITS.maxDeclaredInspections,
    ),
    maxStringLength: clampPositiveInt(
      overrides?.maxStringLength,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxStringLength,
      HARD_CEILING_LIMITS.maxStringLength,
    ),
    maxDepth: clampPositiveInt(
      overrides?.maxDepth,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxDepth,
      HARD_CEILING_LIMITS.maxDepth,
    ),
    maxNodes: clampPositiveInt(
      overrides?.maxNodes,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxNodes,
      HARD_CEILING_LIMITS.maxNodes,
    ),
    maxArrayLength: clampPositiveInt(
      overrides?.maxArrayLength,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxArrayLength,
      HARD_CEILING_LIMITS.maxArrayLength,
    ),
    maxBytes: clampPositiveInt(
      overrides?.maxBytes,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxBytes,
      HARD_CEILING_LIMITS.maxBytes,
    ),
    maxCallsPerHandle: clampPositiveInt(
      overrides?.maxCallsPerHandle,
      DEFAULT_INTELLIGENCE_NAMESPACE_LIMITS.maxCallsPerHandle,
      HARD_CEILING_LIMITS.maxCallsPerHandle,
    ),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function assertAllowedKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_ARG_KEYS.includes(key) || !allowed.includes(key)) {
      throw new IntelligenceNamespaceError({
        code: 'invalid-input',
        message: `Unexpected field '${key}' in ${label}.`,
      });
    }
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else bytes += 3;
  }
  return bytes;
}

function boundString(value: string, maxLength: number): { readonly value: string; readonly truncated: boolean } {
  if (value.length <= maxLength) {
    return { value, truncated: false };
  }
  // safety-cap: enforces IntelligenceNamespaceLimits.maxStringLength sandbox detach bound
  return { value: value.slice(0, maxLength), truncated: true };
}

interface DetachState {
  nodes: number;
  truncated: boolean;
  readonly limits: IntelligenceNamespaceLimits;
  readonly ancestors: Set<object>;
}

function detachJsonValue(value: unknown, depth: number, state: DetachState): unknown {
  state.nodes += 1;
  if (state.nodes > state.limits.maxNodes) {
    state.truncated = true;
    return undefined;
  }

  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      state.truncated = true;
      return undefined;
    }
    return value;
  }
  if (typeof value === 'string') {
    const bounded = boundString(value, state.limits.maxStringLength);
    if (bounded.truncated) state.truncated = true;
    return bounded.value;
  }
  if (typeof value !== 'object') {
    state.truncated = true;
    return undefined;
  }

  if (state.ancestors.has(value)) {
    state.truncated = true;
    return undefined;
  }
  if (depth >= state.limits.maxDepth) {
    state.truncated = true;
    return undefined;
  }

  state.ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const length = Math.min(value.length, state.limits.maxArrayLength);
      if (value.length > length) state.truncated = true;
      const out: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        if (state.nodes >= state.limits.maxNodes) {
          state.truncated = true;
          break;
        }
        const entry = detachJsonValue(value[i], depth + 1, state);
        out.push(entry === undefined ? null : entry);
      }
      return Object.freeze(out);
    }

    if (!isPlainObject(value)) {
      state.truncated = true;
      return undefined;
    }

    const out: Record<string, unknown> = Object.create(null);
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_ARG_KEYS.includes(key)) {
        state.truncated = true;
        continue;
      }
      if (state.nodes >= state.limits.maxNodes) {
        state.truncated = true;
        break;
      }
      const next = detachJsonValue(value[key], depth + 1, state);
      if (next !== undefined) {
        const boundedKey = boundString(key, state.limits.maxStringLength);
        if (boundedKey.truncated) state.truncated = true;
        out[boundedKey.value] = next;
      }
    }
    return Object.freeze({ ...out });
  } finally {
    state.ancestors.delete(value);
  }
}

function detachBoundedPayload(
  value: unknown,
  limits: IntelligenceNamespaceLimits,
  maxBytesOverride?: number,
): { readonly data: unknown; readonly truncated: boolean } {
  const maxBytes =
    typeof maxBytesOverride === 'number' && Number.isFinite(maxBytesOverride) && maxBytesOverride > 0
      ? Math.min(limits.maxBytes, Math.floor(maxBytesOverride))
      : limits.maxBytes;

  const state: DetachState = {
    nodes: 0,
    truncated: false,
    limits: { ...limits, maxBytes },
    ancestors: new Set<object>(),
  };

  const detached = detachJsonValue(value, 0, state);
  if (detached === undefined) {
    return { data: undefined, truncated: state.truncated };
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(detached) ?? '';
  } catch {
    return { data: undefined, truncated: true };
  }

  if (utf8ByteLength(serialized) > maxBytes) {
    return { data: undefined, truncated: true };
  }

  return { data: detached, truncated: state.truncated };
}

function detachDescriptor(
  descriptor: PublicContributorDescriptor,
  limits: IntelligenceNamespaceLimits,
): { readonly descriptor: PublicContributorDescriptor; readonly truncated: boolean } {
  let truncated = false;
  const str = (value: string): string => {
    const bounded = boundString(value, limits.maxStringLength);
    if (bounded.truncated) truncated = true;
    return bounded.value;
  };

  const families: IntelligenceContributionKind[] = [];
  for (const family of descriptor.families) {
    families.push(family);
  }

  let requiredFor: string[] | undefined;
  if (Array.isArray(descriptor.requiredFor) && descriptor.requiredFor.length > 0) {
    const count = Math.min(descriptor.requiredFor.length, limits.maxArrayLength);
    if (descriptor.requiredFor.length > count) truncated = true;
    requiredFor = descriptor.requiredFor.slice(0, count).map(str);
    Object.freeze(requiredFor);
  }

  let declaredInspections: DeclaredInspectionSummary[] | undefined;
  if (Array.isArray(descriptor.declaredInspections) && descriptor.declaredInspections.length > 0) {
    const count = Math.min(descriptor.declaredInspections.length, limits.maxDeclaredInspections);
    if (descriptor.declaredInspections.length > count) truncated = true;
    declaredInspections = descriptor.declaredInspections.slice(0, count).map((entry) =>
      Object.freeze({
        namespace: str(entry.namespace),
        operation: str(entry.operation),
      }),
    );
    Object.freeze(declaredInspections);
  }

  Object.freeze(families);

  const detached: PublicContributorDescriptor = Object.freeze({
    id: str(descriptor.id),
    label: str(descriptor.label),
    version: str(descriptor.version),
    description: str(descriptor.description),
    families,
    ...(requiredFor ? { requiredFor } : {}),
    ...(descriptor.supportsDelta !== undefined ? { supportsDelta: Boolean(descriptor.supportsDelta) } : {}),
    ...(descriptor.maxSignalCount !== undefined && Number.isFinite(descriptor.maxSignalCount)
      ? { maxSignalCount: Math.max(1, Math.floor(descriptor.maxSignalCount)) }
      : {}),
    ...(declaredInspections ? { declaredInspections } : {}),
  });

  return { descriptor: detached, truncated };
}

function sameAuthority(a: IntelligenceAuthorityContext, b: IntelligenceAuthorityContext): boolean {
  return (
    sameAuthorityPartition(a, b) &&
    a.authorityFingerprint === b.authorityFingerprint &&
    a.sessionGeneration === b.sessionGeneration
  );
}

function failureResult(
  handleId: string,
  code: IntelligenceNamespaceFailureCode,
  error: string,
  checkedAt: string,
): IntelligenceInspectionLookupResult {
  return Object.freeze({
    ok: false,
    handleId,
    code,
    error,
    checkedAt,
  });
}

function createAbortComposite(
  parentSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { readonly signal: AbortSignal; cleanup(): void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const onParentAbort = (): void => {
    const reason =
      parentSignal?.reason instanceof Error
        ? parentSignal.reason
        : new IntelligenceNamespaceError({ code: 'cancelled', message: 'Intelligence inspection was cancelled.' });
    controller.abort(reason);
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      onParentAbort();
      return { signal: controller.signal, cleanup: () => {} };
    }
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }

  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timer = setTimeout(() => {
      controller.abort(
        new IntelligenceNamespaceError({ code: 'cancelled', message: 'Intelligence inspection timed out.' }),
      );
    }, Math.floor(timeoutMs));
  }

  return {
    signal: controller.signal,
    cleanup(): void {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (parentSignal) {
        parentSignal.removeEventListener('abort', onParentAbort);
      }
    },
  };
}

function mapAuthorityErrorCode(error: IntelligenceAuthorityError): IntelligenceNamespaceFailureCode {
  switch (error.code) {
    case 'expired-item':
      return 'expired-handle';
    case 'cross-partition-access':
      return 'cross-partition-access';
    case 'revoked-authority':
      return 'authority-changed';
    default:
      return 'authority-unavailable';
  }
}

function safeCall<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

function bindRunApi(options: IntelligenceNamespaceOptions, limits: IntelligenceNamespaceLimits, run?: PoCodemodeRun) {
  const now = (): string => options.now?.() ?? new Date().toISOString();
  const handleCalls = new Map<string, number>();

  const assertLiveAccess = (member: IntelligenceNamespaceMember): void => {
    if (run?.signal.aborted) {
      throw new IntelligenceNamespaceError({
        code: 'cancelled',
        message: `Intelligence call '${member}' was cancelled.`,
      });
    }
    if (options.isActive && !options.isActive()) {
      throw new IntelligenceNamespaceError({
        code: 'namespace-inactive',
        message: 'Intelligence namespace is no longer active for this session.',
      });
    }
    if (options.isAllowed && !options.isAllowed(member, run)) {
      throw new IntelligenceNamespaceError({
        code: 'member-denied',
        message: `Intelligence namespace member '${member}' is not permitted for the current caller.`,
      });
    }
  };

  /**
   * Resolves authority on every call and fails closed when it belongs to a different session than
   * the run (or the mounted session id), so the namespace never needs authority at mount time.
   */
  const readRunAuthority = (): IntelligenceAuthorityContext | undefined => {
    const authority = safeCall(options.resolveAuthority);
    if (!authority) return undefined;
    const expectedSessionId = run?.sessionId ?? options.sessionId;
    if (expectedSessionId !== undefined && authority.sessionId !== expectedSessionId) return undefined;
    return authority;
  };

  const resolveLiveAuthority = (): IntelligenceAuthorityContext => {
    const authority = readRunAuthority();
    if (!authority) {
      throw new IntelligenceNamespaceError({
        code: 'authority-unavailable',
        message: 'Current intelligence authority context is unavailable.',
      });
    }
    return authority;
  };

  const resolveLiveIntelligence = (): PoIntelligenceService => {
    const service = safeCall(options.resolveIntelligence);
    if (!service) {
      throw new IntelligenceNamespaceError({
        code: 'service-unavailable',
        message: 'Live intelligence service is unavailable for this session.',
      });
    }
    return service;
  };

  const sortedDescriptors = (service: PoIntelligenceService): readonly PublicContributorDescriptor[] =>
    [...service.describe()].sort((a, b) => a.id.localeCompare(b.id));

  async function operational(member: OperationalMember, input?: unknown) {
    assertLiveAccess(member);
    const auth = resolveLiveAuthority();
    let id: string | undefined;
    if (member === 'related' || member === 'explain') {
      if (!isPlainObject(input) || typeof input.id !== 'string' || !input.id || input.id.length > 128)
        throw new IntelligenceNamespaceError({ code: 'invalid-input', message: 'Expected a session reference id.' });
      assertAllowedKeys(input, ['id'], member);
      id = input.id;
    } else if (input !== undefined)
      throw new IntelligenceNamespaceError({ code: 'invalid-input', message: 'Session context takes no arguments.' });
    if (!options.readOperational || !run)
      throw new IntelligenceNamespaceError({
        code: 'service-unavailable',
        message: 'Operational context is unavailable.',
      });
    const result = await options.readOperational(member, run.signal, id);
    assertLiveAccess(member);
    if (!sameAuthority(auth, resolveLiveAuthority()))
      throw new IntelligenceNamespaceError({ code: 'authority-changed', message: 'Session authority changed.' });
    return result;
  }
  const api: IntelligenceNamespaceApi = {
    context: (input?: unknown) => operational('context', input),
    objectives: (input?: unknown) => operational('objectives', input),
    routines: (input?: unknown) => operational('routines', input),
    blockers: (input?: unknown) => operational('blockers', input),
    dependencies: (input?: unknown) => operational('dependencies', input),
    health: (input?: unknown) => operational('health', input),
    related: (input) => operational('related', input),
    explain: (input) => operational('explain', input),

    async contributors(input?: IntelligenceContributorsInput): Promise<IntelligenceContributorPage> {
      assertLiveAccess('contributors');
      const checkedAt = now();

      let limit = limits.maxContributors;
      let offset = 0;

      if (input !== undefined) {
        if (!isPlainObject(input)) {
          throw new IntelligenceNamespaceError({
            code: 'invalid-input',
            message: 'contributors() input must be a plain object.',
          });
        }
        assertAllowedKeys(input, ALLOWED_CONTRIBUTORS_KEYS, 'contributors()');
        if (input.limit !== undefined) {
          if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1) {
            throw new IntelligenceNamespaceError({
              code: 'invalid-input',
              message: 'contributors().limit must be a positive integer.',
            });
          }
          limit = Math.min(input.limit, limits.maxContributors);
        }
        if (input.cursor !== undefined) {
          if (typeof input.cursor !== 'string' || !CURSOR_PATTERN.test(input.cursor)) {
            throw new IntelligenceNamespaceError({
              code: 'invalid-input',
              message: 'contributors().cursor must be an opaque cursor.',
            });
          }
          const parsed = Number.parseInt(input.cursor, 10);
          if (!Number.isSafeInteger(parsed) || parsed < 0) {
            throw new IntelligenceNamespaceError({
              code: 'invalid-input',
              message: 'contributors().cursor is out of range.',
            });
          }
          offset = parsed;
        }
      }

      const authority = resolveLiveAuthority();
      if (input?.cursor !== undefined && input.cursor !== contributorCursor(offset, authority))
        throw new IntelligenceNamespaceError({
          code: 'cross-partition-access',
          message: 'Contributor cursor is not valid here.',
        });
      const service = resolveLiveIntelligence();
      const all = sortedDescriptors(service);

      // Re-verify live authority/lifecycle before returning detached metadata.
      assertLiveAccess('contributors');
      const postAuthority = resolveLiveAuthority();
      if (!sameAuthority(authority, postAuthority)) {
        throw new IntelligenceNamespaceError({
          code: 'authority-changed',
          message: 'Intelligence authority changed while listing contributors.',
        });
      }

      const slice = all.slice(offset, offset + limit);
      let truncated = false;
      const contributors = slice.map((entry) => {
        const detached = detachDescriptor(entry, limits);
        if (detached.truncated) truncated = true;
        return detached.descriptor;
      });
      const nextOffset = offset + slice.length;
      const hasMore = nextOffset < all.length;

      return Object.freeze({
        contributors: Object.freeze(contributors),
        total: all.length,
        truncated: truncated || hasMore,
        ...(hasMore ? { nextCursor: contributorCursor(nextOffset, authority) } : {}),
        checkedAt,
      });
    },

    async contributor(id: string): Promise<IntelligenceContributorLookupResult> {
      assertLiveAccess('contributor');
      const checkedAt = now();

      if (typeof id !== 'string' || id.trim().length === 0 || id.length > MAX_CONTRIBUTOR_ID_LENGTH) {
        throw new IntelligenceNamespaceError({
          code: 'invalid-input',
          message: 'contributor() id must be a non-empty bounded string.',
        });
      }

      const authority = resolveLiveAuthority();
      const service = resolveLiveIntelligence();
      const match = service.describe().find((entry) => entry.id === id);

      assertLiveAccess('contributor');
      const postAuthority = resolveLiveAuthority();
      if (!sameAuthority(authority, postAuthority)) {
        throw new IntelligenceNamespaceError({
          code: 'authority-changed',
          message: 'Intelligence authority changed while reading contributor metadata.',
        });
      }

      if (!match) {
        return Object.freeze({ found: false, checkedAt });
      }

      const detached = detachDescriptor(match, limits);
      return Object.freeze({
        found: true,
        contributor: detached.descriptor,
        ...(detached.truncated ? { truncated: true } : {}),
        checkedAt,
      });
    },

    async inspect(input: IntelligenceInspectInput): Promise<IntelligenceInspectionLookupResult> {
      const checkedAt = now();
      assertLiveAccess('inspect');

      if (!isPlainObject(input)) {
        throw new IntelligenceNamespaceError({
          code: 'invalid-input',
          message: 'inspect() input must be a plain object.',
        });
      }
      assertAllowedKeys(input, ALLOWED_INSPECT_KEYS, 'inspect()');

      const { handleId } = input;
      if (typeof handleId !== 'string' || handleId.trim().length === 0 || handleId.length > MAX_HANDLE_ID_LENGTH) {
        throw new IntelligenceNamespaceError({
          code: 'invalid-input',
          message: 'inspect().handleId must be a non-empty bounded opaque string.',
        });
      }

      let safeArgs: Record<string, unknown> | undefined;
      if (input.args !== undefined) {
        if (!isPlainObject(input.args)) {
          throw new IntelligenceNamespaceError({
            code: 'invalid-input',
            message: 'inspect().args must be a plain object.',
          });
        }
        const detachedArgs = detachBoundedPayload(input.args, limits);
        if (detachedArgs.truncated || !isPlainObject(detachedArgs.data)) {
          throw new IntelligenceNamespaceError({
            code: 'invalid-input',
            message: 'inspect().args exceeded bounded JSON-safe input limits.',
          });
        }
        safeArgs = detachedArgs.data;
      }

      const engine = options.resolveEngine ? safeCall(options.resolveEngine) : undefined;
      if (!engine) {
        return failureResult(
          handleId,
          'engine-unavailable',
          'Live intelligence engine service is unavailable.',
          checkedAt,
        );
      }

      const authority = readRunAuthority();
      if (!authority) {
        return failureResult(
          handleId,
          'authority-unavailable',
          'Current intelligence authority context is unavailable.',
          checkedAt,
        );
      }

      const handle = options.resolveHandle ? safeCall(() => options.resolveHandle?.(handleId, authority)) : undefined;
      if (!handle) {
        return failureResult(
          handleId,
          'handle-not-found',
          `Inspection handle '${handleId}' is unknown, stale, or not authorized for this session.`,
          checkedAt,
        );
      }

      if (handle.handleId !== handleId) {
        return failureResult(
          handleId,
          'stale-handle',
          `Resolved inspection handle does not match opaque id '${handleId}'.`,
          checkedAt,
        );
      }

      try {
        assertInspectionHandleAuthority(handle, authority, checkedAt);
      } catch (error) {
        if (error instanceof IntelligenceAuthorityError) {
          return failureResult(handleId, mapAuthorityErrorCode(error), error.message, checkedAt);
        }
        return failureResult(handleId, 'authority-unavailable', 'Inspection handle authority check failed.', checkedAt);
      }

      const intelligence = safeCall(options.resolveIntelligence);
      if (!intelligence) {
        return failureResult(
          handleId,
          'service-unavailable',
          'Live intelligence service is unavailable for contributor verification.',
          checkedAt,
        );
      }

      const ownerDescriptor = intelligence.describe().find((entry) => entry.id === handle.contributorId);
      if (!ownerDescriptor) {
        return failureResult(
          handleId,
          'contributor-inactive',
          `Contributor '${handle.contributorId}' for handle '${handleId}' is no longer active.`,
          checkedAt,
        );
      }

      const declared = ownerDescriptor.declaredInspections?.some(
        (entry) => entry.namespace === handle.namespace && entry.operation === handle.operation,
      );
      if (!declared) {
        return failureResult(
          handleId,
          'undeclared-inspection',
          `Inspection '${handle.namespace}.${handle.operation}' is not declared by contributor '${handle.contributorId}'.`,
          checkedAt,
        );
      }

      const maxCalls =
        typeof handle.limits.maxCalls === 'number' &&
        Number.isFinite(handle.limits.maxCalls) &&
        handle.limits.maxCalls > 0
          ? Math.min(limits.maxCallsPerHandle, Math.floor(handle.limits.maxCalls))
          : limits.maxCallsPerHandle;
      const usedCalls = handleCalls.get(handleId) ?? 0;
      if (usedCalls >= maxCalls) {
        return failureResult(
          handleId,
          'call-limit-exceeded',
          `Inspection handle '${handleId}' exceeded its per-run call limit (${maxCalls}).`,
          checkedAt,
        );
      }
      handleCalls.set(handleId, usedCalls + 1);

      const composite = createAbortComposite(run?.signal, handle.limits.timeoutMs);
      try {
        assertLiveAccess('inspect');
        const result = await engine.inspectEvidence(handle, authority, safeArgs, composite.signal);

        // Re-check lifecycle, caller restrictions, authority, and handle validity after async work.
        if (composite.signal.aborted) {
          return failureResult(handleId, 'cancelled', 'Intelligence inspection was cancelled.', now());
        }
        assertLiveAccess('inspect');

        const postAuthority = readRunAuthority();
        if (!postAuthority || !sameAuthority(authority, postAuthority)) {
          return failureResult(
            handleId,
            'authority-changed',
            'Intelligence authority changed during evidence inspection.',
            now(),
          );
        }

        const postHandle = options.resolveHandle
          ? safeCall(() => options.resolveHandle?.(handleId, postAuthority))
          : undefined;
        if (
          !postHandle ||
          postHandle.handleId !== handle.handleId ||
          postHandle.contributorId !== handle.contributorId
        ) {
          return failureResult(
            handleId,
            'stale-handle',
            `Inspection handle '${handleId}' was invalidated during evidence lookup.`,
            now(),
          );
        }

        try {
          assertInspectionHandleAuthority(postHandle, postAuthority, now());
        } catch (error) {
          if (error instanceof IntelligenceAuthorityError) {
            return failureResult(handleId, mapAuthorityErrorCode(error), error.message, now());
          }
          return failureResult(handleId, 'authority-unavailable', 'Inspection handle authority changed.', now());
        }

        if (!result.ok) {
          const boundedError =
            typeof result.error === 'string'
              ? boundString(result.error, limits.maxStringLength).value
              : 'Evidence inspection failed.';
          return failureResult(handleId, 'inspection-failed', boundedError, result.checkedAt ?? now());
        }

        const bounded = detachBoundedPayload(result.data, limits, handle.limits.maxBytes);
        return Object.freeze({
          ok: true,
          handleId,
          ...(bounded.data !== undefined ? { data: bounded.data } : {}),
          truncated: Boolean(result.truncated) || bounded.truncated,
          checkedAt: result.checkedAt ?? now(),
        });
      } catch (error) {
        if (error instanceof IntelligenceNamespaceError) {
          throw error;
        }
        if (composite.signal.aborted) {
          return failureResult(handleId, 'cancelled', 'Intelligence inspection was cancelled.', now());
        }
        return failureResult(
          handleId,
          'inspection-failed',
          error instanceof Error
            ? boundString(error.message, limits.maxStringLength).value
            : 'Evidence inspection failed.',
          now(),
        );
      } finally {
        composite.cleanup();
      }
    },
  };

  return Object.freeze(api);
}

/**
 * Builds the portable, read-only `intelligence` codemode namespace.
 * Every call resolves the live intelligence service, engine, authority, and opaque handle.
 */
export function createIntelligenceNamespace(options: IntelligenceNamespaceOptions): PoCodemodeNamespace {
  if (
    options.sessionId !== undefined &&
    (typeof options.sessionId !== 'string' || options.sessionId.trim().length === 0)
  ) {
    throw new IntelligenceNamespaceError({
      code: 'invalid-input',
      message: 'sessionId must be a non-empty string when provided.',
    });
  }
  const limits = resolveLimits(options.limits);

  return Object.freeze({
    name: INTELLIGENCE_NAMESPACE_NAME,
    summary:
      'Read-only session context, objectives, routines, blockers, dependencies, health, contributor metadata and scoped evidence.',
    declarations: INTELLIGENCE_NAMESPACE_DECLARATIONS,
    portable: true,
    guide: INTELLIGENCE_NAMESPACE_GUIDE,
    equivalentService: PO_INTELLIGENCE_SERVICE,
    access: Object.freeze({
      childScope: 'session-only' as const,
      members: Object.freeze({
        context: Object.freeze({ effect: 'read' as const }),
        objectives: Object.freeze({ effect: 'read' as const }),
        routines: Object.freeze({ effect: 'read' as const }),
        blockers: Object.freeze({ effect: 'read' as const }),
        dependencies: Object.freeze({ effect: 'read' as const }),
        health: Object.freeze({ effect: 'read' as const }),
        related: Object.freeze({ effect: 'read' as const }),
        explain: Object.freeze({ effect: 'read' as const }),
        contributors: Object.freeze({ effect: 'read' as const, forkReadonly: 'steering' as const }),
        contributor: Object.freeze({ effect: 'read' as const }),
        inspect: Object.freeze({ effect: 'read' as const, forkReadonly: 'steering' as const }),
      }),
    }),
    bind(run: PoCodemodeRun): Record<string, unknown> {
      if (options.sessionId !== undefined && run.sessionId !== options.sessionId) {
        throw new IntelligenceNamespaceError({
          code: 'authority-unavailable',
          message: 'Intelligence namespace cannot bind to a different session.',
        });
      }
      return { ...bindRunApi(options, limits, run) };
    },
  });
}

/**
 * Registers the read-only `intelligence` codemode namespace on a live `PoCodemodeService`.
 * Intended for host/runtime wiring (task #32). Disposing the returned registration immediately
 * invalidates closures captured from prior runs.
 */
export function mountIntelligenceNamespace(
  codemode: Pick<PoCodemodeService, 'register'>,
  options: MountIntelligenceNamespaceOptions,
): PoCodemodeRegistration {
  let disposed = false;
  const namespace = createIntelligenceNamespace({
    ...options,
    isActive: () => !disposed && (options.isActive?.() ?? true),
  });
  const registration = codemode.register(options.source ?? INTELLIGENCE_NAMESPACE_DEFAULT_SOURCE, namespace);
  return Object.freeze({
    dispose(): void {
      if (disposed) return;
      disposed = true;
      registration.dispose();
    },
  });
}
