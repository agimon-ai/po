import type {
  IntelligenceAuthorityContext,
  IntelligenceContributionKind,
  IntelligenceInspectionHandle,
  IntelligenceInvalidReference,
  IntelligenceReference,
  ProvenancedIntelligenceItem,
  SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { Context, Effect, References } from 'effect';

import { sameAuthorityPartition } from '../authority';
import type {
  BoundEvidenceEntry,
  BoundInspectionEvidenceEntry,
  BoundIntelligenceRevalidator,
  BoundItemEvidenceEntry,
  DetailedInvalidReference,
  DetailedRevalidationResult,
  EvidenceLiveRevisionCheckResult,
  EvidenceReferenceRevision,
  IntelligenceRevalidatorOptions,
  RevalidationFailureDetail,
} from './types';

export type {
  BoundEvidenceEntry,
  BoundInspectionEvidenceEntry,
  BoundIntelligenceRevalidator,
  BoundItemEvidenceEntry,
  DetailedInvalidReference,
  DetailedRevalidationResult,
  EvidenceLiveRevisionCheck,
  EvidenceLiveRevisionCheckInput,
  EvidenceLiveRevisionCheckResult,
  EvidenceReferenceRevision,
  IntelligenceRevalidator,
  IntelligenceRevalidatorOptions,
  RevalidationFailureDetail,
} from './types';

type InvalidFailure = {
  readonly reason: IntelligenceInvalidReference['reason'];
  readonly detail: RevalidationFailureDetail;
};

type SnapshotIndexEntry =
  | { readonly state: 'unique'; readonly entry: BoundEvidenceEntry }
  | { readonly state: 'ambiguous' };

const FAILURE_MISSING: InvalidFailure = Object.freeze({ reason: 'missing', detail: 'missing' });
const FAILURE_AMBIGUOUS: InvalidFailure = Object.freeze({ reason: 'missing', detail: 'ambiguous' });
const FAILURE_STALE: InvalidFailure = Object.freeze({ reason: 'stale', detail: 'stale' });
const FAILURE_REVOKED: InvalidFailure = Object.freeze({ reason: 'revoked', detail: 'revoked' });
const FAILURE_AUTHORITY_CHANGED: InvalidFailure = Object.freeze({
  reason: 'authority-changed',
  detail: 'authority-changed',
});
const FAILURE_EXPIRED: InvalidFailure = Object.freeze({ reason: 'expired', detail: 'expired' });
const FAILURE_DISPOSED: InvalidFailure = Object.freeze({ reason: 'revoked', detail: 'disposed' });
const FAILURE_GENERATION_REPLACED: InvalidFailure = Object.freeze({
  reason: 'stale',
  detail: 'generation-replaced',
});
const FAILURE_CONTRIBUTOR_INACTIVE: InvalidFailure = Object.freeze({
  reason: 'revoked',
  detail: 'contributor-inactive',
});
const FAILURE_ABORTED: InvalidFailure = Object.freeze({ reason: 'revoked', detail: 'aborted' });
const FAILURE_CHECK_ERROR: InvalidFailure = Object.freeze({ reason: 'revoked', detail: 'check-error' });

const LIVE_STATUS_FAILURES: Readonly<
  Record<Exclude<EvidenceLiveRevisionCheckResult['status'], 'current'>, InvalidFailure>
> = Object.freeze({
  stale: FAILURE_STALE,
  revoked: FAILURE_REVOKED,
  missing: FAILURE_MISSING,
  expired: FAILURE_EXPIRED,
  'authority-changed': FAILURE_AUTHORITY_CHANGED,
  ambiguous: FAILURE_AMBIGUOUS,
});

function makeInvalid(ref: string, failure: InvalidFailure): DetailedInvalidReference {
  return Object.freeze({
    ref,
    reason: failure.reason,
    detail: failure.detail,
  });
}

function freezeAuthority(authority: IntelligenceAuthorityContext): IntelligenceAuthorityContext {
  return Object.freeze({
    principalIssuer: authority.principalIssuer,
    principalSubject: authority.principalSubject,
    identityKind: authority.identityKind,
    constituency: authority.constituency,
    lane: authority.lane,
    partitionKey: authority.partitionKey,
    ...(authority.spaceId !== undefined ? { spaceId: authority.spaceId } : {}),
    ...(authority.parentSpaceId !== undefined ? { parentSpaceId: authority.parentSpaceId } : {}),
    ...(authority.workspaceId !== undefined ? { workspaceId: authority.workspaceId } : {}),
    sessionId: authority.sessionId,
    sessionGeneration: authority.sessionGeneration,
    trustedAssistant: authority.trustedAssistant,
    ...(authority.seatId !== undefined ? { seatId: authority.seatId } : {}),
    grants: Object.freeze([...authority.grants]) as string[],
    permittedDestinations: Object.freeze([...authority.permittedDestinations]) as string[],
    authorityFingerprint: authority.authorityFingerprint,
  });
}

function cloneReference(reference: IntelligenceReference): IntelligenceReference {
  return Object.freeze({
    namespace: reference.namespace,
    resourceType: reference.resourceType,
    resourceId: reference.resourceId,
    revision: reference.revision,
    ...(reference.windowId !== undefined ? { windowId: reference.windowId } : {}),
  });
}

function serializeReferenceIdentity(ref: {
  readonly namespace: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly windowId?: string;
}): string {
  return JSON.stringify([ref.namespace, ref.resourceType, ref.resourceId, ref.windowId ?? null]);
}

function buildItemEntry(item: ProvenancedIntelligenceItem, kind: IntelligenceContributionKind): BoundItemEvidenceEntry {
  return Object.freeze({
    entryKind: 'item',
    ref: item.id,
    kind,
    revision: item.revision,
    contributorId: item.provenance.contributorId,
    registrationGeneration: item.provenance.registrationGeneration,
    sessionGeneration: item.provenance.sessionGeneration,
    authorityFingerprint: item.provenance.authorityFingerprint,
    partitionKey: item.provenance.partitionKey,
    expiresAt: item.expiresAt,
    provenanceValidUntil: item.provenance.validUntil,
    references: Object.freeze(item.references.map(cloneReference)),
  });
}

function buildInspectionEntry(handle: IntelligenceInspectionHandle): BoundInspectionEvidenceEntry {
  return Object.freeze({
    entryKind: 'inspection',
    ref: handle.handleId,
    contributorId: handle.contributorId,
    namespace: handle.namespace,
    operation: handle.operation,
    authorityFingerprint: handle.authorityFingerprint,
    partitionKey: handle.partitionKey,
    expiresAt: handle.expiresAt,
  });
}

function indexPacket(packet: SteeringPacket): ReadonlyMap<string, SnapshotIndexEntry> {
  const index = new Map<string, SnapshotIndexEntry>();
  const register = (entry: BoundEvidenceEntry): void => {
    const existing = index.get(entry.ref);
    if (existing !== undefined) {
      index.set(entry.ref, { state: 'ambiguous' });
      return;
    }
    index.set(entry.ref, { state: 'unique', entry });
  };

  for (const item of packet.directions) register(buildItemEntry(item, 'direction'));
  for (const item of packet.signals) register(buildItemEntry(item, 'signal'));
  for (const item of packet.guidance) register(buildItemEntry(item, 'guidance'));
  for (const item of packet.opportunities) register(buildItemEntry(item, 'opportunity'));
  for (const item of packet.suppressions) register(buildItemEntry(item, 'suppression'));
  for (const handle of packet.inspections) register(buildInspectionEntry(handle));

  return index;
}

function resolveNowMs(nowFn: () => Date | string | number): number {
  const value = nowFn();
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return Date.parse(value);
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const expiresMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresMs) || !Number.isFinite(nowMs)) {
    return true;
  }
  return expiresMs <= nowMs;
}

function checkAuthorityMatch(
  expected: IntelligenceAuthorityContext,
  candidate: IntelligenceAuthorityContext | undefined,
): InvalidFailure | undefined {
  if (!candidate) return FAILURE_REVOKED;
  if (candidate.sessionGeneration !== expected.sessionGeneration) {
    return FAILURE_GENERATION_REPLACED;
  }
  if (!sameAuthorityPartition(expected, candidate)) {
    return FAILURE_AUTHORITY_CHANGED;
  }
  return undefined;
}

function checkPacketHeaderMatch(
  packetMeta: {
    readonly sessionGeneration: string;
    readonly authorityFingerprint: string;
    readonly partitionKey: string;
    readonly lane: SteeringPacket['lane'];
    readonly validUntil: string;
  },
  boundAuthority: IntelligenceAuthorityContext,
): InvalidFailure | undefined {
  if (packetMeta.sessionGeneration !== boundAuthority.sessionGeneration) {
    return FAILURE_GENERATION_REPLACED;
  }
  if (
    packetMeta.authorityFingerprint !== boundAuthority.authorityFingerprint ||
    packetMeta.partitionKey !== boundAuthority.partitionKey ||
    packetMeta.lane !== boundAuthority.lane
  ) {
    return FAILURE_AUTHORITY_CHANGED;
  }
  return undefined;
}

function checkEntryStatic(
  entry: BoundEvidenceEntry,
  boundAuthority: IntelligenceAuthorityContext,
  nowMs: number,
  isContributorActive: ((contributorId: string, registrationGeneration: string) => boolean) | undefined,
): InvalidFailure | undefined {
  if (entry.entryKind === 'item') {
    if (entry.sessionGeneration !== boundAuthority.sessionGeneration) {
      return FAILURE_GENERATION_REPLACED;
    }
    if (
      entry.authorityFingerprint !== boundAuthority.authorityFingerprint ||
      entry.partitionKey !== boundAuthority.partitionKey
    ) {
      return FAILURE_AUTHORITY_CHANGED;
    }
    if (isExpired(entry.expiresAt, nowMs) || isExpired(entry.provenanceValidUntil, nowMs)) {
      return FAILURE_EXPIRED;
    }
    if (isContributorActive && !isContributorActive(entry.contributorId, entry.registrationGeneration)) {
      return FAILURE_CONTRIBUTOR_INACTIVE;
    }
    return undefined;
  }

  if (
    entry.authorityFingerprint !== boundAuthority.authorityFingerprint ||
    entry.partitionKey !== boundAuthority.partitionKey
  ) {
    return FAILURE_AUTHORITY_CHANGED;
  }
  if (isExpired(entry.expiresAt, nowMs)) {
    return FAILURE_EXPIRED;
  }
  return undefined;
}

const AMBIGUOUS_REVISION = Symbol('ambiguous');

function verifyReferenceRevisions(
  expected: readonly IntelligenceReference[],
  live: readonly EvidenceReferenceRevision[],
): InvalidFailure | undefined {
  const byIdentity = new Map<string, string | typeof AMBIGUOUS_REVISION>();
  for (const item of live) {
    if (
      !item ||
      typeof item.namespace !== 'string' ||
      typeof item.resourceType !== 'string' ||
      typeof item.resourceId !== 'string' ||
      typeof item.revision !== 'string'
    ) {
      return FAILURE_CHECK_ERROR;
    }
    const key = serializeReferenceIdentity(item);
    byIdentity.set(key, byIdentity.has(key) ? AMBIGUOUS_REVISION : item.revision);
  }

  for (const ref of expected) {
    const key = serializeReferenceIdentity(ref);
    const liveRev = byIdentity.get(key);
    if (liveRev === undefined) return FAILURE_MISSING;
    if (liveRev === AMBIGUOUS_REVISION) return FAILURE_AMBIGUOUS;
    if (liveRev !== ref.revision) return FAILURE_STALE;
  }

  return undefined;
}

function evaluateLiveResult(entry: BoundEvidenceEntry, result: unknown): InvalidFailure | undefined {
  if (!result || typeof result !== 'object') {
    return FAILURE_CHECK_ERROR;
  }
  const status = (result as { readonly status?: unknown }).status;
  if (status === 'current') {
    if (entry.entryKind === 'item') {
      const typed = result as {
        readonly revision?: unknown;
        readonly referenceRevisions?: unknown;
      };
      if (typeof typed.revision !== 'string' || typed.revision !== entry.revision) {
        return FAILURE_STALE;
      }
      if (entry.references.length > 0 && typed.referenceRevisions !== undefined) {
        if (!Array.isArray(typed.referenceRevisions)) {
          return FAILURE_CHECK_ERROR;
        }
        return verifyReferenceRevisions(entry.references, typed.referenceRevisions as EvidenceReferenceRevision[]);
      }
    }
    return undefined;
  }
  if (typeof status === 'string' && Object.hasOwn(LIVE_STATUS_FAILURES, status)) {
    return LIVE_STATUS_FAILURES[status as Exclude<EvidenceLiveRevisionCheckResult['status'], 'current'>];
  }
  return FAILURE_CHECK_ERROR;
}

const runAbortable = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));

function runWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new DOMException('Aborted', 'AbortError'));
  }
  return runAbortable(
    Effect.raceFirst(
      Effect.callback<T, unknown>((resume) => {
        void promise.then(
          (value) => resume(Effect.succeed(value)),
          (err: unknown) => resume(Effect.fail(err)),
        );
      }),
      Effect.callback<never, unknown>((resume) => {
        const onAbort = (): void => {
          resume(Effect.fail(new DOMException('Aborted', 'AbortError')));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener('abort', onAbort));
      }),
    ),
  );
}

function finalizeResult(
  validRefs: string[],
  invalidRefs: DetailedInvalidReference[],
  checkedAt: string,
  forceInvalid = false,
): DetailedRevalidationResult {
  return Object.freeze({
    valid: !forceInvalid && invalidRefs.length === 0,
    validRefs: Object.freeze(validRefs),
    invalidRefs: Object.freeze(invalidRefs),
    checkedAt,
  });
}

function deduplicateRefs(refs: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const ref of refs) {
    if (!seen.has(ref)) {
      seen.add(ref);
      unique.push(ref);
    }
  }
  return unique;
}

/**
 * Creates a typed, immutable evidence revalidator bound to an exact SteeringPacket
 * and host-verified authority context. Enforces pre-flight and post-await checks for
 * unknown, ambiguous, stale, expired, disposed, replaced generation, and revoked state.
 */
export function createIntelligenceRevalidator(options: IntelligenceRevalidatorOptions): BoundIntelligenceRevalidator {
  const boundAuthority = freezeAuthority(options.authority);
  const packetMeta = Object.freeze({
    packetId: options.packet.packetId,
    sessionGeneration: options.packet.sessionGeneration,
    authorityFingerprint: options.packet.authorityFingerprint,
    partitionKey: options.packet.partitionKey,
    lane: options.packet.lane,
    validUntil: options.packet.validUntil,
  });
  const packetHeaderFailure = checkPacketHeaderMatch(packetMeta, boundAuthority);
  const entryIndex = indexPacket(options.packet);
  const nowFn = options.now ?? (() => Date.now());
  const { checkLiveRevision, getCurrentAuthority, isContributorActive, isDisposed, getCurrentSessionGeneration } =
    options;

  let localDisposed = false;

  const checkGlobalState = (
    callAuthority: IntelligenceAuthorityContext,
    signal: AbortSignal | undefined,
    nowMs: number,
  ): InvalidFailure | undefined => {
    if (signal?.aborted) return FAILURE_ABORTED;
    if (localDisposed || isDisposed?.()) return FAILURE_DISPOSED;
    if (packetHeaderFailure) return packetHeaderFailure;

    const callAuthFailure = checkAuthorityMatch(boundAuthority, callAuthority);
    if (callAuthFailure) return callAuthFailure;

    if (getCurrentSessionGeneration) {
      const liveGen = getCurrentSessionGeneration();
      if (liveGen === undefined) return FAILURE_REVOKED;
      if (liveGen !== boundAuthority.sessionGeneration) return FAILURE_GENERATION_REPLACED;
    }

    if (getCurrentAuthority) {
      const liveAuthFailure = checkAuthorityMatch(boundAuthority, getCurrentAuthority());
      if (liveAuthFailure) return liveAuthFailure;
    }

    if (isExpired(packetMeta.validUntil, nowMs)) return FAILURE_EXPIRED;

    return undefined;
  };

  return {
    packetId: packetMeta.packetId,
    sessionGeneration: packetMeta.sessionGeneration,
    authorityFingerprint: packetMeta.authorityFingerprint,
    partitionKey: packetMeta.partitionKey,
    get disposed() {
      return localDisposed || (isDisposed?.() ?? false);
    },
    dispose() {
      localDisposed = true;
    },
    async revalidate(refs, authority, signal) {
      const uniqueRefs = deduplicateRefs(refs);
      const startNowMs = resolveNowMs(nowFn);
      const initialFailure = checkGlobalState(authority, signal, startNowMs);
      if (initialFailure) {
        return finalizeResult(
          [],
          uniqueRefs.map((ref) => makeInvalid(ref, initialFailure)),
          new Date(Number.isFinite(startNowMs) ? startNowMs : Date.now()).toISOString(),
          true,
        );
      }

      const invalidByRef = new Map<string, DetailedInvalidReference>();
      const candidates: Array<{ readonly ref: string; readonly entry: BoundEvidenceEntry }> = [];

      for (const ref of uniqueRefs) {
        if (typeof ref !== 'string' || ref.trim().length === 0) {
          invalidByRef.set(ref, makeInvalid(ref, FAILURE_MISSING));
          continue;
        }
        const indexed = entryIndex.get(ref);
        if (!indexed) {
          invalidByRef.set(ref, makeInvalid(ref, FAILURE_MISSING));
          continue;
        }
        if (indexed.state === 'ambiguous') {
          invalidByRef.set(ref, makeInvalid(ref, FAILURE_AMBIGUOUS));
          continue;
        }
        const staticFailure = checkEntryStatic(indexed.entry, boundAuthority, startNowMs, isContributorActive);
        if (staticFailure) {
          invalidByRef.set(ref, makeInvalid(ref, staticFailure));
          continue;
        }
        candidates.push({ ref, entry: indexed.entry });
      }

      const checkedCandidates: Array<{ readonly ref: string; readonly entry: BoundEvidenceEntry }> = [];
      for (const candidate of candidates) {
        const currentNowMs = resolveNowMs(nowFn);
        const midFailure = checkGlobalState(authority, signal, currentNowMs);
        if (midFailure) {
          return finalizeResult(
            [],
            uniqueRefs.map((ref) => invalidByRef.get(ref) ?? makeInvalid(ref, midFailure)),
            new Date(Number.isFinite(currentNowMs) ? currentNowMs : Date.now()).toISOString(),
            true,
          );
        }

        let liveResult: unknown;
        try {
          liveResult = await runWithAbort(
            Promise.resolve(
              checkLiveRevision({
                ref: candidate.ref,
                entry: candidate.entry,
                authority: boundAuthority,
                signal,
              }),
            ),
            signal,
          );
        } catch (err) {
          const failure =
            signal?.aborted || (err instanceof Error && err.name === 'AbortError')
              ? FAILURE_ABORTED
              : FAILURE_CHECK_ERROR;
          invalidByRef.set(candidate.ref, makeInvalid(candidate.ref, failure));
          continue;
        }

        const evalFailure = evaluateLiveResult(candidate.entry, liveResult);
        if (evalFailure) {
          invalidByRef.set(candidate.ref, makeInvalid(candidate.ref, evalFailure));
          continue;
        }

        checkedCandidates.push(candidate);
      }

      // Post-await TOCTOU verification across all candidates.
      const endNowMs = resolveNowMs(nowFn);
      const checkedAt = new Date(Number.isFinite(endNowMs) ? endNowMs : Date.now()).toISOString();
      const postFailure = checkGlobalState(authority, signal, endNowMs);
      if (postFailure) {
        return finalizeResult(
          [],
          uniqueRefs.map((ref) => invalidByRef.get(ref) ?? makeInvalid(ref, postFailure)),
          checkedAt,
          true,
        );
      }

      for (const candidate of checkedCandidates) {
        const postEntryFailure = checkEntryStatic(candidate.entry, boundAuthority, endNowMs, isContributorActive);
        if (postEntryFailure) {
          invalidByRef.set(candidate.ref, makeInvalid(candidate.ref, postEntryFailure));
        }
      }

      const validRefs: string[] = [];
      const invalidRefs: DetailedInvalidReference[] = [];
      for (const ref of uniqueRefs) {
        const invalid = invalidByRef.get(ref);
        if (invalid) {
          invalidRefs.push(invalid);
        } else {
          validRefs.push(ref);
        }
      }

      return finalizeResult(validRefs, invalidRefs, checkedAt);
    },
  };
}
