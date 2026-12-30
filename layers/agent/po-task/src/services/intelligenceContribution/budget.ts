/**
 * Hard budget enforcement and safe delta encoding for `@agimon-ai/po-task`
 * intelligence batches.
 *
 * Matches `@agimon-ai/po-intelligence` collector budgets:
 * - max 8 signals per contributor batch
 * - max 8 KiB (8,192 UTF-8 bytes) serialized JSON batch payload
 * - max 1,200 rendered characters across emitted items
 * - every `isDelta: true` batch explicitly carries `removedIds`
 */

import type {
  IntelligenceAuthorityContext,
  IntelligenceContribution,
  IntelligenceDeltaBatch,
  IntelligenceOpportunity,
  IntelligenceSignal,
  IntelligenceSuppression,
} from '@agimon-ai/po-core/intelligence';

import { fnv1a } from './authority';

export const TASK_MAX_SIGNALS = 8;
export const TASK_MAX_PAYLOAD_BYTES = 8 * 1024;
export const TASK_MAX_RENDERED_CHARS = 1_200;

const utf8Encoder = new TextEncoder();
const MAX_CURSOR_CACHE_ENTRIES = 16;

export interface BoundedBatchInput {
  readonly docRev: number;
  readonly authority: IntelligenceAuthorityContext;
  readonly cursor?: string;
  readonly signals: readonly IntelligenceSignal[];
  readonly suppressions: readonly IntelligenceSuppression[];
  readonly opportunities: readonly IntelligenceOpportunity[];
  readonly maxSignals: number;
  readonly maxPayloadBytes?: number;
  readonly maxRenderedChars?: number;
}

export function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Matches `countRenderedChars` in `@agimon-ai/po-intelligence` collector. */
export function countRenderedChars(items: readonly IntelligenceContribution[]): number {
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

export function computeCursor(
  docRev: number,
  authority: IntelligenceAuthorityContext,
  items: readonly IntelligenceContribution[],
): string {
  const signature = items.map((item) => `${item.id}@${item.revision}`).join(';');
  const material = [String(docRev), authority.partitionKey, authority.authorityFingerprint, signature].join('|');
  return `task-v1:${docRev}:${items.length}:${fnv1a(material)}`;
}

/** Partition-isolated cache of previously emitted item IDs per cursor for safe tombstones. */
export interface EmittedCursorCache {
  remember(authority: IntelligenceAuthorityContext, cursor: string, items: readonly IntelligenceContribution[]): void;
  lookup(authority: IntelligenceAuthorityContext, cursor: string): readonly string[] | undefined;
  clear(): void;
}

function cacheKey(authority: IntelligenceAuthorityContext, cursor: string): string {
  return JSON.stringify([authority.partitionKey, authority.authorityFingerprint, cursor]);
}

export function createEmittedCursorCache(): EmittedCursorCache {
  const entries = new Map<string, readonly string[]>();

  return {
    remember(authority, cursor, items) {
      const key = cacheKey(authority, cursor);
      if (entries.has(key)) entries.delete(key);
      entries.set(
        key,
        items.map((item) => item.id),
      );
      while (entries.size > MAX_CURSOR_CACHE_ENTRIES) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
    },
    lookup(authority, cursor) {
      return entries.get(cacheKey(authority, cursor));
    },
    clear() {
      entries.clear();
    },
  };
}

/**
 * Produces a safe empty batch when inactive, disposed, or unauthorized.
 * Always includes explicit `removedIds` whenever `isDelta: true`.
 */
export function buildEmptyBatch(
  authority: IntelligenceAuthorityContext,
  cursor: string | undefined,
  cache: EmittedCursorCache,
): IntelligenceDeltaBatch {
  if (cursor !== undefined) {
    const previousIds = cache.lookup(authority, cursor);
    if (previousIds !== undefined) {
      return {
        items: [],
        removedIds: [...previousIds],
        isDelta: true,
      };
    }
  }
  return {
    items: [],
    isDelta: false,
  };
}

function selectUnderRenderedCap(
  signals: readonly IntelligenceSignal[],
  suppressions: readonly IntelligenceSuppression[],
  opportunities: readonly IntelligenceOpportunity[],
  maxSignals: number,
  maxRenderedChars: number,
): {
  signals: IntelligenceSignal[];
  suppressions: IntelligenceSuppression[];
  opportunities: IntelligenceOpportunity[];
} {
  const keptSignals: IntelligenceSignal[] = [];
  const keptSuppressions: IntelligenceSuppression[] = [];
  const keptOpportunities: IntelligenceOpportunity[] = [];
  let usedChars = 0;

  for (const signal of signals) {
    if (keptSignals.length >= maxSignals) break;
    const cost = signal.summary.length;
    if (usedChars + cost > maxRenderedChars) continue;
    keptSignals.push(signal);
    usedChars += cost;
  }

  for (const suppression of suppressions) {
    const cost = suppression.reason.length;
    if (usedChars + cost > maxRenderedChars) continue;
    keptSuppressions.push(suppression);
    usedChars += cost;
  }

  const keptSignalIds = new Set(keptSignals.map((item) => item.id));
  for (const opportunity of opportunities) {
    if (!opportunity.evidenceRefs.every((ref) => keptSignalIds.has(ref))) continue;
    const cost = opportunity.summary.length + opportunity.expectedBenefit.length;
    if (usedChars + cost > maxRenderedChars) continue;
    keptOpportunities.push(opportunity);
    usedChars += cost;
  }

  return {
    signals: keptSignals,
    suppressions: keptSuppressions,
    opportunities: keptOpportunities,
  };
}

/**
 * Drops the lowest-priority item while keeping every surviving opportunity's
 * `evidenceRefs` intact. Returns false when no items remain to drop.
 */
function dropLowestPriorityItem(selected: {
  signals: IntelligenceSignal[];
  suppressions: IntelligenceSuppression[];
  opportunities: IntelligenceOpportunity[];
}): boolean {
  if (selected.opportunities.length > 0) {
    selected.opportunities.pop();
    return true;
  }
  if (selected.suppressions.length > 0) {
    selected.suppressions.pop();
    return true;
  }
  if (selected.signals.length > 0) {
    selected.signals.pop();
    return true;
  }
  return false;
}

/**
 * Bounds emitted items to signal count, rendered char, and UTF-8 byte caps,
 * returning either a no-change delta (with explicit `removedIds: []`) or a
 * full replacement (`isDelta: false`).
 */
export function buildBoundedBatch(input: BoundedBatchInput, cache: EmittedCursorCache): IntelligenceDeltaBatch {
  const maxSignals = Math.max(1, Math.min(input.maxSignals, TASK_MAX_SIGNALS));
  const maxPayloadBytes = Math.max(
    1,
    Math.min(input.maxPayloadBytes ?? TASK_MAX_PAYLOAD_BYTES, TASK_MAX_PAYLOAD_BYTES),
  );
  const maxRenderedChars = Math.max(
    1,
    Math.min(input.maxRenderedChars ?? TASK_MAX_RENDERED_CHARS, TASK_MAX_RENDERED_CHARS),
  );

  const selected = selectUnderRenderedCap(
    input.signals,
    input.suppressions,
    input.opportunities,
    maxSignals,
    maxRenderedChars,
  );

  for (;;) {
    const items: IntelligenceContribution[] = [
      ...selected.signals,
      ...selected.suppressions,
      ...selected.opportunities,
    ];
    const nextCursor = computeCursor(input.docRev, input.authority, items);
    const unchanged = input.cursor !== undefined && input.cursor === nextCursor;
    const candidate: IntelligenceDeltaBatch = unchanged
      ? {
          items: [],
          removedIds: [],
          nextCursor,
          isDelta: true,
        }
      : {
          items,
          nextCursor,
          isDelta: false,
        };

    if (utf8ByteLength(JSON.stringify(candidate)) <= maxPayloadBytes) {
      if (!unchanged) {
        cache.remember(input.authority, nextCursor, items);
      }
      return candidate;
    }

    if (!dropLowestPriorityItem(selected)) {
      return {
        items: [],
        isDelta: false,
      };
    }
  }
}
