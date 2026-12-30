import {
  validateIntelligenceDeltaBatch,
  type IntelligenceAuthorityContext,
  type IntelligenceContribution,
  type IntelligenceDegradedContributor,
  type IntelligenceDegradedReason,
  type ProvenancedIntelligenceItem,
  type VerifiedIntelligenceProvenance,
} from '@agimon-ai/po-core/intelligence';
import type { PoTraceContext } from '@agimon-ai/po-core/telemetry';
import { Context, Effect, References } from 'effect';

import {
  evaluatePreInferenceBarrier,
  isDestinationAllowedForAudience,
  restrictAudience,
  validateAuthorityContext,
} from '../authority';
import type { IntelligenceBarrierBlockedItem } from '../authority/types';
import type { RegisteredContributorEntry } from '../contributorRegistry';
import type { IntelligenceContributorOutcomeMetric } from '../intelligenceTelemetry';
import { createCircuitBreaker } from './circuitBreaker';
import { createCursorStore, serializeCursorKey } from './cursors';
import {
  DEFAULT_COLLECTION_BUDGETS,
  type IntelligenceCollectedBatch,
  type IntelligenceCollectionBudgets,
  type IntelligenceCollectionCompleteness,
  type IntelligenceCollectionOutcome,
  type IntelligenceCollector,
  type IntelligenceCollectorOptions,
  type IntelligenceConcurrencyLimiter,
  type IntelligenceCursorKey,
} from './types';

const DEFAULT_ITEM_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_SNAPSHOT_ENTRIES = 256;
const utf8Encoder = new TextEncoder();
const runCollectionEffect = Effect.runPromiseWith(Context.make(References.MinimumLogLevel, 'Info'));

interface SnapshotEntry {
  readonly key: IntelligenceCursorKey;
  readonly registrationGeneration: string;
  readonly revision: number;
  readonly items: ReadonlyMap<string, ProvenancedIntelligenceItem>;
}
interface Waiter {
  readonly grant: (release: () => void) => void;
  readonly cancel: () => void;
  readonly signal: AbortSignal;
  readonly onAbort: () => void;
}

/**
 * Edge-portable async FIFO semaphore used for per-session and per-host concurrency caps.
 * Returns undefined without acquiring a permit when the caller's AbortSignal fires while queued.
 */
export function createConcurrencyLimiter(limit: number): IntelligenceConcurrencyLimiter {
  const cap = Math.max(1, Math.floor(limit));
  let active = 0;
  const waiters: Waiter[] = [];

  const release = (): void => {
    while (waiters.length > 0) {
      const next = waiters.shift()!;
      next.signal.removeEventListener('abort', next.onAbort);
      if (!next.signal.aborted) {
        next.grant(release);
        return;
      }
      next.cancel();
    }
    active = Math.max(0, active - 1);
  };

  return {
    get active() {
      return active;
    },
    get limit() {
      return cap;
    },
    acquire(signal: AbortSignal): Promise<(() => void) | undefined> {
      if (signal.aborted) return Promise.resolve(undefined);
      if (active < cap) {
        active += 1;
        return Promise.resolve(release);
      }
      return runCollectionEffect(
        Effect.callback<(() => void) | undefined>((resume) => {
          const waiter: Waiter = {
            signal,
            grant(fn) {
              resume(Effect.succeed(fn));
            },
            cancel() {
              resume(Effect.undefined);
            },
            onAbort() {
              const index = waiters.indexOf(waiter);
              if (index >= 0) waiters.splice(index, 1);
              signal.removeEventListener('abort', waiter.onAbort);
              resume(Effect.undefined);
            },
          };
          if (signal.aborted) {
            resume(Effect.undefined);
            return;
          }
          signal.addEventListener('abort', waiter.onAbort, { once: true });
          waiters.push(waiter);
          return Effect.sync(() => {
            const index = waiters.indexOf(waiter);
            if (index >= 0) waiters.splice(index, 1);
            signal.removeEventListener('abort', waiter.onAbort);
          });
        }),
      );
    },
  };
}

function resolveBudgets(overrides?: Partial<IntelligenceCollectionBudgets>): IntelligenceCollectionBudgets {
  return {
    maxConcurrentPerSession: Math.max(
      1,
      overrides?.maxConcurrentPerSession ?? DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerSession,
    ),
    maxConcurrentPerHost: Math.max(
      1,
      overrides?.maxConcurrentPerHost ?? DEFAULT_COLLECTION_BUDGETS.maxConcurrentPerHost,
    ),
    maxContributorsPerEvaluation: Math.max(
      1,
      overrides?.maxContributorsPerEvaluation ?? DEFAULT_COLLECTION_BUDGETS.maxContributorsPerEvaluation,
    ),
    contributorTimeoutMs: Math.max(
      1,
      overrides?.contributorTimeoutMs ?? DEFAULT_COLLECTION_BUDGETS.contributorTimeoutMs,
    ),
    totalDeadlineMs: Math.max(1, overrides?.totalDeadlineMs ?? DEFAULT_COLLECTION_BUDGETS.totalDeadlineMs),
    maxPayloadBytes: Math.max(1, overrides?.maxPayloadBytes ?? DEFAULT_COLLECTION_BUDGETS.maxPayloadBytes),
    maxSignalsPerContributor: Math.max(
      1,
      overrides?.maxSignalsPerContributor ?? DEFAULT_COLLECTION_BUDGETS.maxSignalsPerContributor,
    ),
    maxRenderedCharsPerContributor: Math.max(
      1,
      overrides?.maxRenderedCharsPerContributor ?? DEFAULT_COLLECTION_BUDGETS.maxRenderedCharsPerContributor,
    ),
  };
}

function countRenderedChars(items: readonly IntelligenceContribution[]): number {
  let total = 0;
  for (const item of items) {
    switch (item.kind) {
      case 'direction':
        total += item.desiredOutcome.length;
        break;
      case 'signal':
        total += item.summary.length;
        break;
      case 'guidance':
        total += item.text.length;
        break;
      case 'opportunity':
        total += item.summary.length + item.expectedBenefit.length;
        break;
      case 'suppression':
        total += item.reason.length;
        break;
      case 'inspection':
        total += item.namespace.length + item.operation.length;
        break;
    }
  }
  return total;
}

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

function makeDegradedEntry(
  entry: RegisteredContributorEntry,
  reason: IntelligenceDegradedReason,
  message?: string,
): IntelligenceDegradedContributor {
  const result: {
    source: string;
    reason: IntelligenceDegradedReason;
    requiredFor?: string[];
    message?: string;
  } = {
    source: entry.id,
    reason,
  };
  if (entry.definition.requiredFor && entry.definition.requiredFor.length > 0) {
    result.requiredFor = [...entry.definition.requiredFor];
  }
  if (message) {
    result.message = message;
  }
  return Object.freeze(result);
}

function isRequiredEntry(entry: RegisteredContributorEntry, requestedRequired: ReadonlySet<string>): boolean {
  return requestedRequired.has(entry.id) || (entry.definition.requiredFor?.length ?? 0) > 0;
}

function makeCursorKey(
  entry: RegisteredContributorEntry,
  authority: IntelligenceAuthorityContext,
): IntelligenceCursorKey {
  return {
    contributorId: entry.id,
    schemaVersion: entry.definition.version,
    sessionGeneration: authority.sessionGeneration,
    partitionKey: authority.partitionKey,
    authorityFingerprint: authority.authorityFingerprint,
  };
}

const COLLECTION_ABORTED = Symbol('CollectionAborted');

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new Error('Collection aborted'));
  }
  return runCollectionEffect(
    Effect.raceFirst(
      Effect.callback<T, unknown>((resume) => {
        void promise.then(
          (value) => resume(Effect.succeed(value)),
          (error: unknown) => resume(Effect.fail(error)),
        );
      }),
      Effect.callback<never, typeof COLLECTION_ABORTED>((resume) => {
        const onAbort = (): void => {
          resume(Effect.fail(COLLECTION_ABORTED));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
        return Effect.sync(() => signal.removeEventListener('abort', onAbort));
      }),
    ),
  ).catch((error: unknown) => {
    throw error === COLLECTION_ABORTED ? new Error('Collection aborted') : error;
  });
}

function createDeadlineController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { readonly controller: AbortController; readonly isTimedOut: () => boolean; readonly dispose: () => void } {
  const controller = new AbortController();
  let timedOut = false;

  const onParentAbort = (): void => {
    if (!controller.signal.aborted) {
      controller.abort(parentSignal?.reason);
    }
  };

  if (parentSignal) {
    if (parentSignal.aborted) {
      controller.abort(parentSignal.reason);
    } else {
      parentSignal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const timer = setTimeout(() => {
    timedOut = true;
    if (!controller.signal.aborted) {
      controller.abort(new Error('Timeout'));
    }
  }, timeoutMs);

  return {
    controller,
    isTimedOut: () => timedOut,
    dispose() {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

function safeErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.slice(0, 200);
  }
  return 'Contributor collection failed';
}

function compareById<T extends { readonly id: string }>(a: T, b: T): number {
  return a.id.localeCompare(b.id);
}

/**
 * Creates a bounded, authority-enforcing multi-contributor collector with partitioned
 * delta cursors, single-flight circuit breakers, fair rotation, and deadline isolation.
 */
export function createIntelligenceCollector(options: IntelligenceCollectorOptions): IntelligenceCollector {
  const { registry } = options;
  const cursors = options.cursors ?? createCursorStore();
  const circuitBreaker = options.circuitBreaker ?? createCircuitBreaker();
  const budgets = resolveBudgets(options.budgets);
  const hostLimiter = options.hostConcurrencyLimiter ?? createConcurrencyLimiter(budgets.maxConcurrentPerHost);
  const now = options.now ?? (() => Date.now());
  const telemetry = options.telemetry;
  const itemTtlMs = Math.max(1, options.itemTtlMs ?? DEFAULT_ITEM_TTL_MS);
  const maxSnapshotEntries = Math.max(1, Math.floor(options.maxSnapshotEntries ?? DEFAULT_MAX_SNAPSHOT_ENTRIES));

  const changedIds = new Set<string>();
  const snapshots = new Map<string, SnapshotEntry>();
  const contributorEpochs = new Map<string, number>();
  const keyEpochs = new Map<string, number>();
  let invalidationEpoch = 0;
  let snapshotRevisionSeq = 0;
  let rotationOffset = 0;
  let disposed = false;

  const deleteCursorKey = (key: IntelligenceCursorKey): void => {
    if (cursors.delete) {
      cursors.delete(key);
    } else {
      cursors.clearContributor(key.contributorId, key.sessionGeneration);
    }
  };

  const getContributorEpoch = (contributorId: string): number => contributorEpochs.get(contributorId) ?? 0;
  const getKeyEpoch = (serializedKey: string): number => keyEpochs.get(serializedKey) ?? 0;

  const clearKeyState = (key: IntelligenceCursorKey, serializedKey: string): void => {
    deleteCursorKey(key);
    snapshots.delete(serializedKey);
    keyEpochs.set(serializedKey, getKeyEpoch(serializedKey) + 1);
  };

  const clearContributorState = (contributorId: string, sessionGeneration?: string): void => {
    cursors.clearContributor(contributorId, sessionGeneration);
    for (const [serializedKey, entry] of snapshots) {
      if (
        entry.key.contributorId === contributorId &&
        (sessionGeneration === undefined || entry.key.sessionGeneration === sessionGeneration)
      ) {
        snapshots.delete(serializedKey);
        keyEpochs.delete(serializedKey);
      }
    }
    contributorEpochs.set(contributorId, getContributorEpoch(contributorId) + 1);
  };

  const clearAllState = (): void => {
    cursors.clearAll();
    snapshots.clear();
    contributorEpochs.clear();
    keyEpochs.clear();
    invalidationEpoch += 1;
  };

  const setSnapshot = (serializedKey: string, entry: SnapshotEntry): void => {
    if (snapshots.has(serializedKey)) {
      snapshots.delete(serializedKey);
    } else {
      while (snapshots.size >= maxSnapshotEntries) {
        const oldestKey = snapshots.keys().next().value;
        if (oldestKey === undefined) break;
        const oldest = snapshots.get(oldestKey);
        snapshots.delete(oldestKey);
        keyEpochs.delete(oldestKey);
        if (oldest) {
          deleteCursorKey(oldest.key);
        }
      }
    }
    snapshots.set(serializedKey, entry);
  };

  const unsubscribe = registry.onInvalidate((event) => {
    if (event.kind === 'registry-disposed') {
      clearAllState();
      changedIds.clear();
      return;
    }
    if (event.kind === 'reloaded') {
      clearAllState();
      changedIds.clear();
      return;
    }
    if (event.contributorId) {
      clearContributorState(event.contributorId, event.sessionGeneration);
      if (event.kind === 'disposed') {
        changedIds.delete(event.contributorId);
        circuitBreaker.clearContributor(event.contributorId);
      } else if (event.kind === 'registered') {
        changedIds.add(event.contributorId);
      }
    }
  });

  function selectContributors(
    allEntries: readonly RegisteredContributorEntry[],
    maxContributors: number,
    requestedRequired: ReadonlySet<string>,
    authority: IntelligenceAuthorityContext,
  ): {
    readonly selected: readonly RegisteredContributorEntry[];
    readonly skipped: readonly RegisteredContributorEntry[];
  } {
    if (allEntries.length === 0 || maxContributors <= 0) {
      return { selected: [], skipped: [...allEntries] };
    }

    const required: RegisteredContributorEntry[] = [];
    const changed: RegisteredContributorEntry[] = [];
    const regular: RegisteredContributorEntry[] = [];

    for (const entry of allEntries) {
      if (isRequiredEntry(entry, requestedRequired)) {
        required.push(entry);
      } else if (changedIds.has(entry.id)) {
        changed.push(entry);
      } else if (entry.definition.supportsDelta) {
        const entryKey = makeCursorKey(entry, authority);
        const entrySnapshot = snapshots.get(serializeCursorKey(entryKey));
        const hasValidSnapshot =
          entrySnapshot !== undefined && entrySnapshot.registrationGeneration === entry.generation;
        if (!hasValidSnapshot || cursors.get(entryKey) === undefined) {
          changed.push(entry);
        } else {
          regular.push(entry);
        }
      } else {
        regular.push(entry);
      }
    }

    const rotatedRegular: RegisteredContributorEntry[] = [];
    if (regular.length > 0) {
      const start = rotationOffset % regular.length;
      for (let i = 0; i < regular.length; i++) {
        rotatedRegular.push(regular[(start + i) % regular.length]!);
      }
    }

    const ordered = [...required, ...changed, ...rotatedRegular];
    const selected = ordered.slice(0, maxContributors);
    const skipped = ordered.slice(maxContributors);

    if (regular.length > 0) {
      const selectedRegularCount = selected.filter((entry) => regular.includes(entry)).length;
      rotationOffset = (rotationOffset + Math.max(1, selectedRegularCount)) % regular.length;
    }

    for (const entry of selected) {
      changedIds.delete(entry.id);
    }

    return { selected, skipped };
  }

  return {
    markChanged(contributorId: string): void {
      changedIds.add(contributorId);
    },

    invalidateAll(): void {
      changedIds.clear();
      clearAllState();
    },

    invalidateContributor(contributorId: string): void {
      const normalized = contributorId.trim();
      if (normalized.length === 0) return;
      changedIds.delete(normalized);
      clearContributorState(normalized);
    },
    dispose(): void {
      disposed = true;
      unsubscribe();
      changedIds.clear();
      clearAllState();
    },

    async collect(request, collectOptions): Promise<IntelligenceCollectionOutcome> {
      const runCollect = async (collectTraceContext?: PoTraceContext): Promise<IntelligenceCollectionOutcome> => {
        const authority = validateAuthorityContext({ authority: request.authority, now: request.requestedAt });
        const startedAtMs = now();
        const totalDeadlineMs = Math.min(
          request.deadlineMs !== undefined && request.deadlineMs > 0 ? request.deadlineMs : budgets.totalDeadlineMs,
          budgets.totalDeadlineMs,
        );
        const deadlineAtMs = startedAtMs + totalDeadlineMs;
        const requestedMax = request.maxContributors ?? budgets.maxContributorsPerEvaluation;
        const maxContributors = Math.max(0, Math.min(requestedMax, budgets.maxContributorsPerEvaluation));
        const requestedRequired = new Set(request.requiredContributors ?? []);
        const validUntil =
          options.validUntil ??
          new Date(
            (Number.isNaN(Date.parse(request.requestedAt)) ? startedAtMs : Date.parse(request.requestedAt)) + itemTtlMs,
          ).toISOString();

        const excludedIds = new Set(
          (request.excludedContributors ?? []).map((id) => id.trim()).filter((id) => id.length > 0),
        );
        const allEntries =
          excludedIds.size > 0
            ? registry.entries().filter((entry) => !excludedIds.has(entry.id.trim()))
            : registry.entries();
        const { selected, skipped } = selectContributors(allEntries, maxContributors, requestedRequired, authority);

        const batches: IntelligenceCollectedBatch[] = [];
        const items: ProvenancedIntelligenceItem[] = [];
        const blockedItems: IntelligenceBarrierBlockedItem[] = [];
        const degradedContributors: IntelligenceDegradedContributor[] = [];

        // Explicitly requested required contributors that could not fit in the evaluation budget must degrade.
        for (const entry of skipped) {
          if (requestedRequired.has(entry.id)) {
            degradedContributors.push(
              makeDegradedEntry(entry, 'over-budget', 'Required contributor exceeded maxContributorsPerEvaluation'),
            );
          }
        }

        const toRun: RegisteredContributorEntry[] = [];
        for (const entry of selected) {
          if (!circuitBreaker.allow(entry.id, now())) {
            degradedContributors.push(makeDegradedEntry(entry, 'unavailable', 'Circuit breaker open'));
            continue;
          }
          toRun.push(entry);
        }

        const totalDeadline = createDeadlineController(totalDeadlineMs, request.signal);
        const sessionLimiter = createConcurrencyLimiter(budgets.maxConcurrentPerSession);

        const runOne = async (entry: RegisteredContributorEntry): Promise<void> => {
          const entryStartMs = now();
          const cursorKey = makeCursorKey(entry, authority);
          const remainingBeforeAcquire = Math.max(0, deadlineAtMs - now());
          if (remainingBeforeAcquire <= 0 || totalDeadline.controller.signal.aborted) {
            degradedContributors.push(makeDegradedEntry(entry, 'timeout', 'Total collection deadline exceeded'));
            return;
          }

          const releaseSession = await sessionLimiter.acquire(totalDeadline.controller.signal);
          if (!releaseSession) {
            degradedContributors.push(
              makeDegradedEntry(entry, 'timeout', 'Total collection deadline exceeded while queued'),
            );
            return;
          }

          let releaseHost: (() => void) | undefined;
          try {
            releaseHost = await hostLimiter.acquire(totalDeadline.controller.signal);
            if (!releaseHost) {
              degradedContributors.push(
                makeDegradedEntry(entry, 'timeout', 'Total collection deadline exceeded waiting for host capacity'),
              );
              return;
            }

            const serializedKey = serializeCursorKey(cursorKey);
            if (disposed || !registry.isActive(entry.id, entry.generation)) {
              clearContributorState(entry.id, authority.sessionGeneration);
              degradedContributors.push(makeDegradedEntry(entry, 'revoked', 'Contributor disposed before collection'));
              return;
            }

            const remainingMs = Math.max(0, deadlineAtMs - now());
            if (remainingMs <= 0 || totalDeadline.controller.signal.aborted) {
              degradedContributors.push(makeDegradedEntry(entry, 'timeout', 'Total collection deadline exceeded'));
              return;
            }

            const readTimeoutMs = Math.min(budgets.contributorTimeoutMs, remainingMs);
            const regSignal = registry.createCollectionSignal(
              entry.id,
              entry.generation,
              totalDeadline.controller.signal,
            );
            const readDeadline = createDeadlineController(readTimeoutMs, regSignal);
            const startGlobalEpoch = invalidationEpoch;
            const startContributorEpoch = getContributorEpoch(entry.id);
            const startKeyEpoch = getKeyEpoch(serializedKey);
            const existingSnapshot = entry.definition.supportsDelta ? snapshots.get(serializedKey) : undefined;
            const baseSnapshot =
              existingSnapshot !== undefined && existingSnapshot.registrationGeneration === entry.generation
                ? existingSnapshot
                : undefined;
            const baseRevision = baseSnapshot?.revision;
            const rawCursor = entry.definition.supportsDelta ? cursors.get(cursorKey) : undefined;
            const currentCursor = baseSnapshot !== undefined ? rawCursor : undefined;

            let rawBatch: unknown;
            try {
              const collectPromise = Promise.resolve().then(() =>
                entry.definition.collect({
                  authority,
                  cursor: currentCursor,
                  now: request.requestedAt,
                  signal: readDeadline.controller.signal,
                }),
              );
              rawBatch = await raceWithAbort(collectPromise, readDeadline.controller.signal);
            } catch (error) {
              if (disposed || !registry.isActive(entry.id, entry.generation)) {
                clearContributorState(entry.id, authority.sessionGeneration);
                degradedContributors.push(
                  makeDegradedEntry(entry, 'revoked', 'Contributor disposed or reloaded during collection'),
                );
                return;
              }
              clearKeyState(cursorKey, serializedKey);
              if (readDeadline.isTimedOut() || totalDeadline.isTimedOut() || totalDeadline.controller.signal.aborted) {
                circuitBreaker.recordFailure(entry.id, now());
                degradedContributors.push(makeDegradedEntry(entry, 'timeout', 'Contributor read timed out'));
                return;
              }
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(makeDegradedEntry(entry, 'unavailable', safeErrorMessage(error)));
              return;
            } finally {
              readDeadline.dispose();
            }

            // Reject late results if registration or total collection was invalidated while in flight.
            if (disposed || !registry.isActive(entry.id, entry.generation)) {
              clearContributorState(entry.id, authority.sessionGeneration);
              degradedContributors.push(
                makeDegradedEntry(entry, 'revoked', 'Late result rejected after disposal or reload'),
              );
              return;
            }
            if (readDeadline.isTimedOut() || totalDeadline.isTimedOut() || totalDeadline.controller.signal.aborted) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(makeDegradedEntry(entry, 'timeout', 'Late result rejected after deadline'));
              return;
            }

            // Atomic schema validation before accepting items or advancing cursor.
            const validation = validateIntelligenceDeltaBatch(rawBatch);
            if (!validation.ok) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(entry, 'invalid', validation.errors[0] ?? 'Invalid delta batch'),
              );
              return;
            }

            const batch = validation.value;
            if (batch.isDelta === true && !Array.isArray(batch.removedIds)) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(entry, 'invalid', 'Delta batch must provide explicit removedIds tombstones'),
              );
              return;
            }

            const declaredFamilies = new Set(entry.definition.families);
            const undeclaredItem = batch.items.find((item) => !declaredFamilies.has(item.kind));
            if (undeclaredItem) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(entry, 'invalid', `Undeclared contribution kind: ${undeclaredItem.kind}`),
              );
              return;
            }

            // Enforce per-contributor budgets atomically before cursor advancement.
            const maxSignals = Math.min(
              entry.definition.maxSignalCount ?? budgets.maxSignalsPerContributor,
              budgets.maxSignalsPerContributor,
            );
            let signalCount = 0;
            for (const item of batch.items) {
              if (item.kind === 'signal') signalCount += 1;
            }
            if (signalCount > maxSignals) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(entry, 'over-budget', `Signal count ${signalCount} exceeds limit ${maxSignals}`),
              );
              return;
            }

            const payloadBytes = utf8ByteLength(JSON.stringify(batch));
            if (payloadBytes > budgets.maxPayloadBytes) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(
                  entry,
                  'over-budget',
                  `Payload ${payloadBytes} bytes exceeds limit ${budgets.maxPayloadBytes}`,
                ),
              );
              return;
            }

            const renderedChars = countRenderedChars(batch.items);
            if (renderedChars > budgets.maxRenderedCharsPerContributor) {
              clearKeyState(cursorKey, serializedKey);
              circuitBreaker.recordFailure(entry.id, now());
              degradedContributors.push(
                makeDegradedEntry(
                  entry,
                  'over-budget',
                  `Rendered chars ${renderedChars} exceeds limit ${budgets.maxRenderedCharsPerContributor}`,
                ),
              );
              return;
            }

            // Stamp broker-verified provenance and enforce preauthorized audience/destination filtering.
            const authorizedItems: ProvenancedIntelligenceItem[] = [];
            const entryBlockedItems: IntelligenceBarrierBlockedItem[] = [];
            const blockedOrExpiredBatchIds = new Set<string>();
            for (const item of batch.items) {
              if (item.expiresAt <= request.requestedAt) {
                blockedOrExpiredBatchIds.add(item.id);
                entryBlockedItems.push(Object.freeze({ id: item.id, contributorId: entry.id, reason: 'expired-item' }));
                continue;
              }
              const narrowed = restrictAudience(authority, item.audience);
              if (narrowed === undefined) {
                blockedOrExpiredBatchIds.add(item.id);
                entryBlockedItems.push(
                  Object.freeze({ id: item.id, contributorId: entry.id, reason: 'lane-audience-mismatch' }),
                );
                continue;
              }
              const allowedDestinations = authority.permittedDestinations.filter((dest) =>
                isDestinationAllowedForAudience(narrowed, dest, authority),
              );
              if (allowedDestinations.length === 0) {
                blockedOrExpiredBatchIds.add(item.id);
                entryBlockedItems.push(
                  Object.freeze({ id: item.id, contributorId: entry.id, reason: 'destination-denied' }),
                );
                continue;
              }
              const provenance: VerifiedIntelligenceProvenance = Object.freeze({
                contributorId: entry.id,
                registrationGeneration: entry.generation,
                sessionGeneration: authority.sessionGeneration,
                authorityFingerprint: authority.authorityFingerprint,
                partitionKey: authority.partitionKey,
                permittedDestinations: [...allowedDestinations],
                collectedAt: request.requestedAt,
                validUntil,
              });
              const provenanced: ProvenancedIntelligenceItem = Object.freeze({
                ...item,
                audience: narrowed,
                provenance,
              });

              if (options.destination !== undefined) {
                const barrier = evaluatePreInferenceBarrier(
                  [provenanced],
                  authority,
                  options.destination,
                  request.requestedAt,
                  options.forkContext,
                );
                if (barrier.blockedItems.length > 0) {
                  blockedOrExpiredBatchIds.add(item.id);
                  entryBlockedItems.push(...barrier.blockedItems);
                  continue;
                }
              }

              authorizedItems.push(provenanced);
            }

            // Materialize candidate snapshot atomically, applying removedIds tombstones and never extending freshness.
            const isDeltaBatch = batch.isDelta === true;
            const candidateItems = new Map<string, ProvenancedIntelligenceItem>();
            if (isDeltaBatch && baseSnapshot !== undefined) {
              for (const [id, existingItem] of baseSnapshot.items) {
                candidateItems.set(id, existingItem);
              }
              for (const removedId of batch.removedIds ?? []) {
                candidateItems.delete(removedId);
              }
            }
            for (const blockedId of blockedOrExpiredBatchIds) {
              candidateItems.delete(blockedId);
            }
            const incomingIds = new Set<string>();
            for (const item of authorizedItems) {
              candidateItems.set(item.id, item);
              incomingIds.add(item.id);
            }

            // Re-check freshness and barrier for retained unchanged items without mutating provenance/freshness.
            for (const [id, retainedItem] of candidateItems) {
              if (incomingIds.has(id)) continue;
              if (
                retainedItem.expiresAt <= request.requestedAt ||
                retainedItem.provenance.validUntil <= request.requestedAt
              ) {
                candidateItems.delete(id);
                entryBlockedItems.push(Object.freeze({ id, contributorId: entry.id, reason: 'expired-item' }));
                continue;
              }
              if (options.destination !== undefined) {
                const barrier = evaluatePreInferenceBarrier(
                  [retainedItem],
                  authority,
                  options.destination,
                  request.requestedAt,
                  options.forkContext,
                );
                if (barrier.blockedItems.length > 0) {
                  candidateItems.delete(id);
                  entryBlockedItems.push(...barrier.blockedItems);
                }
              }
            }

            const materializedItems = Array.from(candidateItems.values());
            if (entry.definition.supportsDelta && isDeltaBatch) {
              let totalSignals = 0;
              for (const item of materializedItems) {
                if (item.kind === 'signal') totalSignals += 1;
              }
              if (totalSignals > maxSignals) {
                clearKeyState(cursorKey, serializedKey);
                circuitBreaker.recordFailure(entry.id, now());
                degradedContributors.push(
                  makeDegradedEntry(
                    entry,
                    'over-budget',
                    `Materialized signal count ${totalSignals} exceeds limit ${maxSignals}`,
                  ),
                );
                return;
              }
              const materializedRenderedChars = countRenderedChars(materializedItems);
              if (materializedRenderedChars > budgets.maxRenderedCharsPerContributor) {
                clearKeyState(cursorKey, serializedKey);
                circuitBreaker.recordFailure(entry.id, now());
                degradedContributors.push(
                  makeDegradedEntry(
                    entry,
                    'over-budget',
                    `Materialized rendered chars ${materializedRenderedChars} exceeds limit ${budgets.maxRenderedCharsPerContributor}`,
                  ),
                );
                return;
              }
              const materializedPayloadBytes = utf8ByteLength(
                JSON.stringify(materializedItems.map((item) => ({ ...item, provenance: undefined }))),
              );
              if (materializedPayloadBytes > budgets.maxPayloadBytes) {
                clearKeyState(cursorKey, serializedKey);
                circuitBreaker.recordFailure(entry.id, now());
                degradedContributors.push(
                  makeDegradedEntry(
                    entry,
                    'over-budget',
                    `Materialized payload ${materializedPayloadBytes} bytes exceeds limit ${budgets.maxPayloadBytes}`,
                  ),
                );
                return;
              }
            }

            // Commit snapshot and advance cursor only after full validation, budget checks, and race/invalidation checks.
            if (disposed || !registry.isActive(entry.id, entry.generation) || totalDeadline.controller.signal.aborted) {
              clearContributorState(entry.id, authority.sessionGeneration);
              degradedContributors.push(makeDegradedEntry(entry, 'revoked', 'Contributor invalidated before commit'));
              return;
            }
            if (
              invalidationEpoch !== startGlobalEpoch ||
              getContributorEpoch(entry.id) !== startContributorEpoch ||
              getKeyEpoch(serializedKey) !== startKeyEpoch
            ) {
              degradedContributors.push(makeDegradedEntry(entry, 'revoked', 'Contributor invalidated while in flight'));
              return;
            }
            if (entry.definition.supportsDelta && snapshots.get(serializedKey)?.revision !== baseRevision) {
              degradedContributors.push(
                makeDegradedEntry(entry, 'stale', 'Concurrent collection superseded this result'),
              );
              return;
            }

            if (entry.definition.supportsDelta) {
              snapshotRevisionSeq += 1;
              setSnapshot(serializedKey, {
                key: { ...cursorKey },
                registrationGeneration: entry.generation,
                revision: snapshotRevisionSeq,
                items: candidateItems,
              });
            }

            let cursorAdvanced = false;
            if (entry.definition.supportsDelta && batch.nextCursor !== undefined) {
              cursors.set(cursorKey, batch.nextCursor);
              cursorAdvanced = true;
            }

            circuitBreaker.recordSuccess(entry.id);

            const batchRecord: {
              contributorId: string;
              registrationGeneration: string;
              schemaVersion: string;
              items: readonly ProvenancedIntelligenceItem[];
              removedIds: readonly string[];
              isDelta: boolean;
              cursorAdvanced: boolean;
              nextCursor?: string;
              payloadBytes: number;
              renderedChars: number;
              durationMs: number;
            } = {
              contributorId: entry.id,
              registrationGeneration: entry.generation,
              schemaVersion: entry.definition.version,
              items: Object.freeze(authorizedItems),
              removedIds: Object.freeze([...(batch.removedIds ?? [])]),
              isDelta: isDeltaBatch,
              cursorAdvanced,
              payloadBytes,
              renderedChars,
              durationMs: Math.max(0, now() - entryStartMs),
            };
            if (batch.nextCursor !== undefined) {
              batchRecord.nextCursor = batch.nextCursor;
            }

            blockedItems.push(...entryBlockedItems);
            batches.push(Object.freeze(batchRecord));
            items.push(...materializedItems);
          } finally {
            releaseHost?.();
            releaseSession();
          }
        };

        try {
          if (toRun.length > 0) {
            let cursor = 0;
            const workerCount = Math.min(budgets.maxConcurrentPerSession, toRun.length);
            const workers = Array.from({ length: workerCount }, async () => {
              while (cursor < toRun.length) {
                const index = cursor;
                cursor += 1;
                const entry = toRun[index]!;
                const entryStartedAtMs = now();
                const runWithSpan = () =>
                  telemetry !== undefined
                    ? telemetry.runContributorSpan(entry.id, () => runOne(entry), { parent: collectTraceContext })
                    : runOne(entry);
                let contributorThrew = false;
                try {
                  await runWithSpan();
                } catch (error) {
                  contributorThrew = true;
                  throw error;
                } finally {
                  if (telemetry !== undefined) {
                    const addedBatch = batches.find((b) => b.contributorId === entry.id);
                    const addedDegraded = degradedContributors.find((d) => d.source === entry.id);
                    const addedBlocked = blockedItems.filter((b) => b.contributorId === entry.id).length;
                    const outcome: IntelligenceContributorOutcomeMetric = contributorThrew
                      ? 'error'
                      : addedDegraded !== undefined
                        ? (addedDegraded.reason as IntelligenceContributorOutcomeMetric)
                        : addedBatch !== undefined
                          ? 'ok'
                          : 'error';
                    telemetry.recordContributor(
                      {
                        source: entry.id,
                        outcome,
                        durationMs: addedBatch?.durationMs ?? Math.max(0, now() - entryStartedAtMs),
                        itemCount: addedBatch?.items.length ?? 0,
                        blockedCount: addedBlocked,
                        ...(addedBatch !== undefined
                          ? {
                              isDelta: addedBatch.isDelta,
                              payloadBytes: addedBatch.payloadBytes,
                              renderedChars: addedBatch.renderedChars,
                            }
                          : {}),
                      },
                      collectTraceContext,
                    );
                  }
                }
              }
            });
            await Promise.all(workers);
          }
        } finally {
          totalDeadline.dispose();
        }

        batches.sort((a, b) => a.contributorId.localeCompare(b.contributorId));
        items.sort((a, b) => {
          const byContributor = a.provenance.contributorId.localeCompare(b.provenance.contributorId);
          return byContributor !== 0 ? byContributor : compareById(a, b);
        });
        degradedContributors.sort((a, b) => a.source.localeCompare(b.source));
        blockedItems.sort((a, b) => {
          const byContributor = a.contributorId.localeCompare(b.contributorId);
          return byContributor !== 0 ? byContributor : compareById(a, b);
        });

        const hasRequiredDegraded = degradedContributors.some(
          (entry) => requestedRequired.has(entry.source) || (entry.requiredFor?.length ?? 0) > 0,
        );
        const completeness: IntelligenceCollectionCompleteness = hasRequiredDegraded
          ? 'required-degraded'
          : degradedContributors.length > 0
            ? 'optional-degraded'
            : 'complete';

        const durationMs = Math.max(0, now() - startedAtMs);
        const timedOut = totalDeadline.isTimedOut();
        if (telemetry !== undefined) {
          for (const entry of skipped) {
            if (!requestedRequired.has(entry.id)) {
              telemetry.recordContributor({ source: entry.id, outcome: 'skipped', durationMs: 0 }, collectTraceContext);
            } else {
              telemetry.recordContributor(
                { source: entry.id, outcome: 'over-budget', durationMs: 0 },
                collectTraceContext,
              );
            }
          }
          for (const entry of selected) {
            if (!toRun.includes(entry)) {
              telemetry.recordContributor(
                { source: entry.id, outcome: 'unavailable', durationMs: 0 },
                collectTraceContext,
              );
            }
          }
          telemetry.recordCollect(
            {
              completeness,
              outcome: timedOut && completeness === 'complete' ? 'timeout' : completeness,
              durationMs,
              eligibleCount: allEntries.length,
              selectedCount: selected.length,
              skippedCount: skipped.length,
              degradedCount: degradedContributors.length,
              blockedCount: blockedItems.length,
              itemCount: items.length,
              timedOut,
            },
            collectTraceContext,
          );
        }

        return Object.freeze({
          items: Object.freeze(items),
          batches: Object.freeze(batches),
          blockedItems: Object.freeze(blockedItems),
          degradedContributors: Object.freeze(degradedContributors),
          completeness,
          selectedContributorIds: Object.freeze(selected.map((entry) => entry.id).sort((a, b) => a.localeCompare(b))),
          skippedContributorIds: Object.freeze(skipped.map((entry) => entry.id).sort((a, b) => a.localeCompare(b))),
          collectedAt: request.requestedAt,
          durationMs,
          timedOut,
          authority,
        });
      };

      return telemetry !== undefined
        ? telemetry.runCollectSpan((traceContext) => runCollect(traceContext), {
            parent: collectOptions?.parentTraceContext,
          })
        : runCollect(undefined);
    },
  };
}
