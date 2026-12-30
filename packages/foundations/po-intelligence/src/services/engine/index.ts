import type {
  IntelligenceAuthorityContext,
  IntelligenceCollectRequest,
  IntelligenceInspectionHandle,
  IntelligenceInspectionResult,
  IntelligenceRevalidationResult,
  SteeringPacket,
} from '@agimon-ai/po-core/intelligence';
import { Context, Effect, References } from 'effect';

import { IntelligenceAuthorityError } from '../../dataTypes/authorityErrors';
import { assertInspectionHandleAuthority, validateAuthorityContext } from '../authority';
import { createConcurrencyLimiter, createIntelligenceCollector } from '../collection';
import { createCircuitBreaker } from '../collection/circuitBreaker';
import { createCursorStore } from '../collection/cursors';
import { DEFAULT_COLLECTION_BUDGETS } from '../collection/types';
import { classifyInspectError } from '../intelligenceTelemetry';
import { rankOpportunities, resolveOpportunityCanonicalKey } from '../ranking';
import {
  createIntelligenceRevalidator,
  type BoundIntelligenceRevalidator,
  type EvidenceLiveRevisionCheck,
} from '../revalidation';
import { assembleSteeringPacket, createSteeringPacketCache } from '../steeringPacket';
import { prepare } from '../workspaceEngine';
import type { IntelligenceEngine, IntelligenceEngineOptions, IntelligenceTraceCallOptions } from './types';

export type {
  IntelligenceEngine,
  IntelligenceEngineOptions,
  IntelligenceInspectionExecutionInput,
  IntelligenceInspectionExecutor,
  IntelligenceTraceCallOptions,
} from './types';

const DEFAULT_PACKET_TTL_MS = 5 * 60_000;

function authorityScopeKey(authority: IntelligenceAuthorityContext): string {
  return `${authority.sessionGeneration}\0${authority.partitionKey}\0${authority.authorityFingerprint}`;
}

function sameAuthorityIdentity(a: IntelligenceAuthorityContext, b: IntelligenceAuthorityContext): boolean {
  return (
    a.sessionGeneration === b.sessionGeneration &&
    a.partitionKey === b.partitionKey &&
    a.authorityFingerprint === b.authorityFingerprint
  );
}

function parseTimestampMs(value: string): number | undefined {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

const FAIL_CLOSED_REVISION_CHECK: EvidenceLiveRevisionCheck = () => ({ status: 'missing' });

interface HandleEntry {
  readonly scopeKey: string;
  readonly handle: IntelligenceInspectionHandle;
}

interface PacketStateEntry {
  readonly packet: SteeringPacket;
  readonly revalidator: BoundIntelligenceRevalidator;
  readonly contributorIds: ReadonlySet<string>;
}

/**
 * Production session-scoped intelligence engine wiring:
 * live host authority resolve() -> bounded collector (scoped host concurrency,
 * delta cursors, circuit breaker, pre-inference barrier) -> authoritative
 * domain-scoped suppression -> cross-plugin correlation -> deterministic ranking ->
 * bounded SteeringPacket assembly -> live evidence revalidation (#76) ->
 * authority-scoped opaque inspection handle lookup (#75).
 *
 * Caller-supplied request/method authority is never trusted. Missing, invalid,
 * revoked, or mismatched authority fails closed.
 */
export function createIntelligenceEngine(
  options: IntelligenceEngineOptions,
  prepareItems = prepare,
): IntelligenceEngine {
  const runLog = options.runLog ?? Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'));
  const now = options.now ?? (() => Date.now());
  const telemetry = options.telemetry;
  const cursorStore = options.cursorStore ?? createCursorStore();
  const packetCache = options.packetCache ?? createSteeringPacketCache();
  const circuitBreaker = options.circuitBreaker ?? createCircuitBreaker();
  const hostConcurrencyLimiter =
    options.hostConcurrencyLimiter ??
    createConcurrencyLimiter(
      options.collectionBudgets?.maxConcurrentPerHost ?? DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost,
    );
  const collector = createIntelligenceCollector({
    registry: options.registry,
    cursors: cursorStore,
    circuitBreaker,
    hostConcurrencyLimiter,
    now,
    ...(options.collectionBudgets !== undefined ? { budgets: options.collectionBudgets } : {}),
    ...(options.forkContext !== undefined ? { forkContext: options.forkContext } : {}),
    ...(options.itemTtlMs !== undefined ? { itemTtlMs: options.itemTtlMs } : {}),
    ...(telemetry !== undefined ? { telemetry } : {}),
  });

  const packetStates = new Map<string, PacketStateEntry>();
  const handlesById = new Map<string, HandleEntry>();
  let packetSequence = 0;
  let disposed = false;

  const isoNow = (): string => new Date(now()).toISOString();

  const clearScopeHandles = (scopeKey: string): void => {
    for (const [handleId, entry] of handlesById.entries()) {
      if (entry.scopeKey === scopeKey) {
        handlesById.delete(handleId);
      }
    }
  };

  const disposePacketState = (scopeKey: string, entry: PacketStateEntry): void => {
    entry.revalidator.dispose();
    clearScopeHandles(scopeKey);
    packetStates.delete(scopeKey);
  };

  const normalizeContributorIds = (ids?: readonly string[]): string[] => {
    if (!ids || ids.length === 0) return [];
    const unique = new Set<string>();
    for (const id of ids) {
      const trimmed = id.trim();
      if (trimmed.length > 0) unique.add(trimmed);
    }
    return [...unique];
  };

  const invalidateAll = (): void => {
    for (const [scopeKey, entry] of packetStates.entries()) {
      disposePacketState(scopeKey, entry);
    }
    handlesById.clear();
    packetCache.clearAll();
    cursorStore.clearAll();
    collector.invalidateAll?.();
  };

  const invalidateContributor = (contributorId: string): void => {
    for (const [scopeKey, entry] of packetStates.entries()) {
      if (entry.contributorIds.has(contributorId)) {
        disposePacketState(scopeKey, entry);
      }
    }
    for (const [handleId, entry] of handlesById.entries()) {
      if (entry.handle.contributorId === contributorId) {
        handlesById.delete(handleId);
      }
    }
    packetCache.clearContributor(contributorId);
    cursorStore.clearContributor(contributorId);
    collector.invalidateContributor?.(contributorId);
  };

  const invalidateCaches = (contributorIds?: readonly string[]): void => {
    if (contributorIds === undefined) {
      invalidateAll();
      return;
    }
    for (const contributorId of normalizeContributorIds(contributorIds)) {
      invalidateContributor(contributorId);
    }
  };

  const resolveVerifiedLiveAuthority = (): IntelligenceAuthorityContext => {
    if (disposed) {
      throw new IntelligenceAuthorityError({ code: 'revoked-authority', message: 'Intelligence engine is disposed.' });
    }
    let resolved: IntelligenceAuthorityContext | undefined;
    try {
      resolved = options.resolveAuthority();
    } catch (error) {
      throw new IntelligenceAuthorityError({
        code: 'revoked-authority',
        message: error instanceof Error ? error.message : 'Host authority resolution failed.',
      });
    }
    if (resolved === undefined) {
      throw new IntelligenceAuthorityError({ code: 'revoked-authority', message: 'Host authority is unavailable.' });
    }
    return validateAuthorityContext({ authority: resolved, now: isoNow() });
  };

  const tryResolveVerifiedLiveAuthority = (): IntelligenceAuthorityContext | undefined => {
    try {
      return resolveVerifiedLiveAuthority();
    } catch {
      runLog(Effect.logWarning('[po-intelligence] failed to resolve live authority'));
      return undefined;
    }
  };

  const assertCallerMatchesLive = (
    callerAuthority: IntelligenceAuthorityContext | undefined,
    liveAuthority: IntelligenceAuthorityContext,
  ): void => {
    if (callerAuthority === undefined) return;
    if (!sameAuthorityIdentity(callerAuthority, liveAuthority)) {
      throw new IntelligenceAuthorityError({
        code: 'cross-partition-access',
        message: 'Caller-supplied authority does not match live host authority.',
      });
    }
  };

  const nextPacketId = (liveAuthority: IntelligenceAuthorityContext): string => {
    packetSequence += 1;
    const shortFp = liveAuthority.authorityFingerprint.slice(0, 12);
    return `pkt-${liveAuthority.sessionGeneration}-${shortFp}-${packetSequence}`;
  };

  const collectPacket = async (
    request: IntelligenceCollectRequest,
    traceOptions?: IntelligenceTraceCallOptions,
  ): Promise<SteeringPacket> => {
    // Always resolve and validate live host authority first; never trust request.authority.
    const liveAuthority = resolveVerifiedLiveAuthority();
    assertCallerMatchesLive(request.authority, liveAuthority);

    const requestedAtMs = parseTimestampMs(request.requestedAt) ?? now();
    const collectedAt = Number.isNaN(Date.parse(request.requestedAt))
      ? new Date(requestedAtMs).toISOString()
      : request.requestedAt;

    const excludedContributors = normalizeContributorIds(request.excludedContributors);
    const excludedSet = new Set(excludedContributors);
    // Clear any cached packets, handles, cursors, or snapshots for excluded contributors before collection.
    for (const contributorId of excludedContributors) {
      invalidateContributor(contributorId);
    }

    // Never forward caller-supplied authority into the collector.
    const outcome = await collector.collect(
      {
        ...request,
        authority: liveAuthority,
        requestedAt: collectedAt,
        ...(excludedContributors.length > 0 ? { excludedContributors } : {}),
      },
      traceOptions?.parentTraceContext !== undefined
        ? { parentTraceContext: traceOptions.parentTraceContext }
        : undefined,
    );

    // Re-check live authority and disposal after async collection before emitting any packet.
    const postAuthority = resolveVerifiedLiveAuthority();
    if (!sameAuthorityIdentity(postAuthority, liveAuthority)) {
      invalidateAll();
      cursorStore.clearAll();
      throw new IntelligenceAuthorityError({
        code: 'cross-partition-access',
        message: 'Host authority changed during intelligence collection.',
      });
    }

    const {
      suppressionEval,
      suppressions,
      directions,
      signals,
      guidance,
      opportunities,
      canonicalKeyByItem,
      corroborationByKey,
    } = prepareItems(outcome.items, collectedAt, options.suppressionOptions);
    // 3. Deterministic host-calculated ranking with authoritative suppressions excluded.
    const rankStartedAtMs = now();
    const runRank = () =>
      rankOpportunities(opportunities, collectedAt, {
        ...(options.rankingWeights !== undefined ? { weights: options.rankingWeights } : {}),
        suppressedKeys: suppressionEval.suppressedKeys,
        canonicalKeyOf: (item) => canonicalKeyByItem.get(item) ?? resolveOpportunityCanonicalKey(item),
        corroborationByKey,
      });
    let rankedOpportunities: ReturnType<typeof rankOpportunities>;
    if (telemetry !== undefined) {
      try {
        rankedOpportunities = await telemetry.runRankSpan(() => runRank(), {
          parent: traceOptions?.parentTraceContext,
        });
      } catch (error) {
        telemetry.recordRank(
          {
            outcome: 'error',
            durationMs: Math.max(0, now() - rankStartedAtMs),
            eligibleCount: opportunities.length,
            selectedCount: 0,
            suppressedCount: suppressionEval.suppressedKeys.size,
          },
          traceOptions?.parentTraceContext,
        );
        throw error;
      }
    } else {
      rankedOpportunities = runRank();
    }
    const rankDurationMs = Math.max(0, now() - rankStartedAtMs);

    const packetTtlMs = options.packetTtlMs ?? DEFAULT_PACKET_TTL_MS;
    const validUntil = new Date(requestedAtMs + Math.max(0, packetTtlMs)).toISOString();

    const rawDerivedInspections =
      options.deriveInspectionHandles?.(
        { directions, signals, guidance, opportunities: rankedOpportunities.map((entry) => entry.item) },
        liveAuthority,
        collectedAt,
      ) ?? [];
    const derivedInspections =
      excludedSet.size > 0
        ? rawDerivedInspections.filter((handle) => !excludedSet.has(handle.contributorId.trim()))
        : rawDerivedInspections;

    // 4. Bounded, immutable, provenance-stamped SteeringPacket assembly.
    const assembly = assembleSteeringPacket({
      packetId: nextPacketId(liveAuthority),
      authority: liveAuthority,
      now: collectedAt,
      validUntil,
      directions,
      signals,
      guidance,
      rankedOpportunities,
      suppressions,
      inspections: derivedInspections,
      degradedContributors: outcome.degradedContributors,
      ...(request.requiredContributors !== undefined ? { requiredContributors: request.requiredContributors } : {}),
      ...(options.packetBudget !== undefined ? { budget: options.packetBudget } : {}),
      ...(options.suppressionOptions !== undefined ? { suppressionOptions: options.suppressionOptions } : {}),
    });

    const scopeKey = authorityScopeKey(liveAuthority);
    const previousState = packetStates.get(scopeKey);
    if (previousState !== undefined) {
      disposePacketState(scopeKey, previousState);
    }

    const packet = assembly.packet;
    if (telemetry !== undefined) {
      telemetry.recordRank(
        {
          outcome: 'ok',
          durationMs: rankDurationMs,
          eligibleCount: opportunities.length,
          selectedCount: packet.opportunities.length,
          suppressedCount: assembly.meta.suppressedOpportunityCount + suppressionEval.suppressedKeys.size,
          deferredCount: assembly.meta.deferredOpportunityIds.length,
        },
        traceOptions?.parentTraceContext,
      );
      telemetry.recordPacket(
        {
          completeness: outcome.completeness,
          packetChars: assembly.meta.chars,
          estimatedTokens: assembly.meta.estimatedTokens,
          directionCount: packet.directions.length,
          signalCount: packet.signals.length,
          guidanceCount: packet.guidance.length,
          opportunityCount: packet.opportunities.length,
          suppressionCount: packet.suppressions.length,
          degradedCount: packet.degradedContributors.length,
          inspectionCount: packet.inspections.length,
        },
        traceOptions?.parentTraceContext,
      );
    }
    const contributorIds = new Set<string>();
    for (const item of [
      ...packet.directions,
      ...packet.signals,
      ...packet.guidance,
      ...packet.opportunities,
      ...packet.suppressions,
    ]) {
      contributorIds.add(item.provenance.contributorId);
    }
    for (const handle of packet.inspections) {
      contributorIds.add(handle.contributorId);
      handlesById.set(handle.handleId, { scopeKey, handle });
    }

    // 5. Bind live evidence revalidator (#76) to this exact packet and authority.
    const boundRegistryGeneration = options.registry.generation;
    const revalidator = createIntelligenceRevalidator({
      packet,
      authority: liveAuthority,
      checkLiveRevision: options.checkLiveRevision ?? FAIL_CLOSED_REVISION_CHECK,
      getCurrentAuthority: () => tryResolveVerifiedLiveAuthority(),
      isContributorActive: (contributorId, registrationGeneration) =>
        options.registry.generation === boundRegistryGeneration &&
        options.registry.isActive(contributorId, registrationGeneration),
      isDisposed: () => disposed || options.registry.disposed,
      getCurrentSessionGeneration: () => {
        if (options.registry.generation !== boundRegistryGeneration) {
          return undefined;
        }
        return tryResolveVerifiedLiveAuthority()?.sessionGeneration;
      },
      now,
    });

    packetStates.set(scopeKey, { packet, revalidator, contributorIds });
    packetCache.set(
      {
        sessionGeneration: liveAuthority.sessionGeneration,
        partitionKey: liveAuthority.partitionKey,
        authorityFingerprint: liveAuthority.authorityFingerprint,
      },
      packet,
    );

    return packet;
  };

  const revalidate = async (
    refs: readonly string[],
    authority: IntelligenceAuthorityContext,
    signal?: AbortSignal,
  ): Promise<IntelligenceRevalidationResult> => {
    const checkedAt = isoNow();
    const liveAuthority = tryResolveVerifiedLiveAuthority();
    if (liveAuthority === undefined || !sameAuthorityIdentity(authority, liveAuthority)) {
      return {
        valid: false,
        validRefs: [],
        invalidRefs: refs.map((ref) => ({ ref, reason: 'authority-changed' as const })),
        checkedAt,
      };
    }

    const state = packetStates.get(authorityScopeKey(liveAuthority));
    if (state === undefined) {
      return {
        valid: false,
        validRefs: [],
        invalidRefs: refs.map((ref) => ({ ref, reason: 'missing' as const })),
        checkedAt,
      };
    }

    return state.revalidator.revalidate(refs, liveAuthority, signal);
  };

  const resolveHandle = (
    handleId: string,
    authority: IntelligenceAuthorityContext,
  ): IntelligenceInspectionHandle | undefined => {
    const liveAuthority = tryResolveVerifiedLiveAuthority();
    if (liveAuthority === undefined || !sameAuthorityIdentity(authority, liveAuthority)) {
      return undefined;
    }
    const entry = handlesById.get(handleId);
    if (entry === undefined || entry.scopeKey !== authorityScopeKey(liveAuthority)) {
      return undefined;
    }
    try {
      assertInspectionHandleAuthority(entry.handle, liveAuthority, isoNow());
    } catch {
      runLog(Effect.logWarning('[po-intelligence] inspection handle authority check failed'));
      return undefined;
    }
    const expiresMs = parseTimestampMs(entry.handle.expiresAt);
    if (expiresMs === undefined || expiresMs <= now()) {
      handlesById.delete(handleId);
      return undefined;
    }
    return entry.handle;
  };

  const inspectEvidence = async (
    handle: IntelligenceInspectionHandle,
    authority: IntelligenceAuthorityContext,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
    traceOptions?: IntelligenceTraceCallOptions,
  ): Promise<IntelligenceInspectionResult> => {
    const inspectStartedAtMs = now();
    const runInspect = async (): Promise<IntelligenceInspectionResult> => {
      const checkedAt = isoNow();
      const liveAuthority = tryResolveVerifiedLiveAuthority();
      if (liveAuthority === undefined) {
        return { ok: false, handleId: handle.handleId, error: 'authority-unavailable', checkedAt };
      }
      if (!sameAuthorityIdentity(authority, liveAuthority)) {
        return { ok: false, handleId: handle.handleId, error: 'authority-changed', checkedAt };
      }
      if (signal?.aborted) {
        return { ok: false, handleId: handle.handleId, error: 'cancelled', checkedAt };
      }

      const resolved = resolveHandle(handle.handleId, liveAuthority);
      if (resolved === undefined) {
        return { ok: false, handleId: handle.handleId, error: 'handle-not-found', checkedAt };
      }

      try {
        assertInspectionHandleAuthority(resolved, liveAuthority, checkedAt);
      } catch (error) {
        return {
          ok: false,
          handleId: handle.handleId,
          error: error instanceof Error ? error.message : 'cross-partition-access',
          checkedAt,
        };
      }

      if (options.executeInspection === undefined) {
        return { ok: false, handleId: handle.handleId, error: 'inspection-executor-unavailable', checkedAt };
      }

      const result = await options.executeInspection({
        handle: resolved,
        authority: liveAuthority,
        ...(args !== undefined ? { args } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });

      // Re-check live authority and disposal after async inspection.
      const postAuthority = tryResolveVerifiedLiveAuthority();
      if (postAuthority === undefined || !sameAuthorityIdentity(postAuthority, liveAuthority)) {
        return { ok: false, handleId: handle.handleId, error: 'authority-changed', checkedAt: isoNow() };
      }

      return result;
    };

    if (telemetry === undefined) {
      return runInspect();
    }
    try {
      return await telemetry.runInspectSpan(
        handle.contributorId,
        async (inspectTraceContext) => {
          const result = await runInspect();
          telemetry.recordInspect(
            {
              source: handle.contributorId,
              outcome: result.ok ? 'ok' : classifyInspectError(result.error),
              durationMs: Math.max(0, now() - inspectStartedAtMs),
            },
            inspectTraceContext,
          );
          return result;
        },
        { parent: traceOptions?.parentTraceContext },
      );
    } catch (error) {
      telemetry.recordInspect(
        {
          source: handle.contributorId,
          outcome: 'error',
          durationMs: Math.max(0, now() - inspectStartedAtMs),
        },
        traceOptions?.parentTraceContext,
      );
      throw error;
    }
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    invalidateAll();
    collector.dispose?.();
  };

  return {
    collectPacket,
    revalidate,
    inspectEvidence,
    resolveHandle,
    invalidateAll,
    invalidateContributor,
    invalidateCaches,
    markChanged: (contributorId) => collector.markChanged?.(contributorId),
    get disposed() {
      return disposed;
    },
    dispose,
  };
}
