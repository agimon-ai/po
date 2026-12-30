import { validateIntelligenceDeltaBatch, type IntelligenceReference } from '@agimon-ai/po-core/intelligence';

import { DEFAULT_COLLECTION_BUDGETS, type IntelligenceConcurrencyLimiter } from '../collection/types';
import type { ContributorRegistry } from '../contributorRegistry';
import type { EvidenceLiveRevisionCheck, EvidenceLiveRevisionCheckResult, EvidenceReferenceRevision } from './types';

export interface LiveRevisionCheckOptions {
  readonly registry: ContributorRegistry;
  readonly hostConcurrencyLimiter?: IntelligenceConcurrencyLimiter;
  readonly contributorTimeoutMs?: number;
  readonly now?: () => number;
}

function createAbortError(): Error {
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError');
  }
  const error = new Error('Aborted');
  error.name = 'AbortError';
  return error;
}

function parseTimestampMs(value: string): number | undefined {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function combineSignals(
  first: AbortSignal,
  second: AbortSignal,
): { readonly signal: AbortSignal; readonly cleanup: () => void } {
  if (first.aborted || second.aborted) {
    const controller = new AbortController();
    controller.abort(first.aborted ? first.reason : second.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort(first.aborted ? first.reason : second.reason);
  };
  first.addEventListener('abort', onAbort, { once: true });
  second.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    cleanup: () => {
      first.removeEventListener('abort', onAbort);
      second.removeEventListener('abort', onAbort);
    },
  };
}

function toReferenceRevisions(references: readonly IntelligenceReference[]): readonly EvidenceReferenceRevision[] {
  return references.map((reference) => ({
    namespace: reference.namespace,
    resourceType: reference.resourceType,
    resourceId: reference.resourceId,
    revision: reference.revision,
    ...(reference.windowId !== undefined ? { windowId: reference.windowId } : {}),
  }));
}

/**
 * Safe live read-only revision verifier for the production intelligence runtime.
 *
 * Re-reads only the bound contributor entry without passing or advancing a delta cursor,
 * enforces the host concurrency limiter and per-contributor timeout, validates the returned
 * batch strictly, and verifies both item revision and underlying reference revisions.
 * Any missing, inactive, expired, malformed, or failing read fails closed.
 */
export function createLiveRevisionCheck(options: LiveRevisionCheckOptions): EvidenceLiveRevisionCheck {
  const now = options.now ?? (() => Date.now());
  const timeoutMs = options.contributorTimeoutMs ?? DEFAULT_COLLECTION_BUDGETS.contributorTimeoutMs;

  return async ({ entry, authority, signal }): Promise<EvidenceLiveRevisionCheckResult> => {
    if (options.registry.disposed) {
      return { status: 'revoked' };
    }
    if (
      entry.partitionKey !== authority.partitionKey ||
      entry.authorityFingerprint !== authority.authorityFingerprint
    ) {
      return { status: 'authority-changed' };
    }
    if (signal?.aborted) {
      throw createAbortError();
    }

    const nowMs = now();
    const expiresAtMs = parseTimestampMs(entry.expiresAt);
    if (expiresAtMs === undefined || expiresAtMs <= nowMs) {
      return { status: 'expired' };
    }

    if (entry.entryKind === 'inspection') {
      const registered = options.registry.get(entry.contributorId);
      if (!registered) {
        return { status: 'revoked' };
      }
      const declared = registered.definition.inspections?.some(
        (inspection) => inspection.namespace === entry.namespace && inspection.operation === entry.operation,
      );
      if (!declared) {
        return { status: 'revoked' };
      }
      return { status: 'current' };
    }

    const provenanceValidUntilMs = parseTimestampMs(entry.provenanceValidUntil);
    if (provenanceValidUntilMs === undefined || provenanceValidUntilMs <= nowMs) {
      return { status: 'expired' };
    }

    if (!options.registry.isActive(entry.contributorId, entry.registrationGeneration)) {
      return { status: 'revoked' };
    }
    const registered = options.registry.get(entry.contributorId);
    if (!registered || registered.generation !== entry.registrationGeneration) {
      return { status: 'revoked' };
    }

    const registrationSignal = options.registry.createCollectionSignal(
      entry.contributorId,
      entry.registrationGeneration,
      signal,
    );
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), Math.max(1, timeoutMs));
    const combined = combineSignals(registrationSignal, timeoutController.signal);
    let releaseHost: (() => void) | undefined;

    try {
      if (options.hostConcurrencyLimiter !== undefined) {
        releaseHost = await options.hostConcurrencyLimiter.acquire(combined.signal);
        if (releaseHost === undefined) {
          if (signal?.aborted) throw createAbortError();
          return { status: 'revoked' };
        }
      }

      if (combined.signal.aborted) {
        if (signal?.aborted) throw createAbortError();
        return { status: 'revoked' };
      }

      const rawBatch = await registered.definition.collect({
        authority,
        now: new Date(now()).toISOString(),
        signal: combined.signal,
      });

      if (signal?.aborted) {
        throw createAbortError();
      }
      if (combined.signal.aborted) {
        return { status: 'revoked' };
      }
      if (!options.registry.isActive(entry.contributorId, entry.registrationGeneration)) {
        return { status: 'revoked' };
      }

      const validated = validateIntelligenceDeltaBatch(rawBatch);
      if (!validated.ok) {
        return { status: 'missing' };
      }

      const removed = validated.value.removedIds?.includes(entry.ref) ?? false;
      const matches = validated.value.items.filter((item) => item.id === entry.ref);

      if (removed) {
        return matches.length > 0 ? { status: 'ambiguous' } : { status: 'missing' };
      }
      if (matches.length === 0) {
        return { status: 'missing' };
      }
      if (matches.length > 1) {
        return { status: 'ambiguous' };
      }

      const liveItem = matches[0]!;
      if (liveItem.revision !== entry.revision) {
        return { status: 'stale' };
      }

      if (entry.references.length > 0) {
        const liveReferences =
          'references' in liveItem && Array.isArray(liveItem.references) ? liveItem.references : [];
        return {
          status: 'current',
          revision: liveItem.revision,
          referenceRevisions: toReferenceRevisions(liveReferences),
        };
      }

      return { status: 'current', revision: liveItem.revision };
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw error;
      }
      return { status: 'missing' };
    } finally {
      clearTimeout(timer);
      combined.cleanup();
      releaseHost?.();
    }
  };
}
