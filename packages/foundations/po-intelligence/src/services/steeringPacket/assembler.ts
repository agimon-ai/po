import {
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAuthorityContext,
  type IntelligenceDegradedContributor,
  type IntelligenceDirection,
  type IntelligenceGuidance,
  type IntelligenceInspectionHandle,
  type IntelligenceOpportunity,
  type IntelligencePacketState,
  type IntelligencePriority,
  type IntelligenceSignal,
  type IntelligenceSuppression,
  type ProvenancedIntelligenceItem,
  type SteeringPacket,
} from '@agimon-ai/po-core/intelligence';

import { canonicalReferenceKey } from '../correlation';
import { resolveOpportunityCanonicalKey } from '../ranking';
import { canonicalSuppressionRefKey, evaluateSuppressions, isItemSuppressed } from '../suppression';
import type {
  SteeringPacketAssembler,
  SteeringPacketAssemblyInput,
  SteeringPacketAssemblyResult,
  SteeringPacketBudget,
  SteeringPacketDropReason,
  SteeringPacketSize,
} from './types';

export const DEFAULT_STEERING_PACKET_BUDGET: SteeringPacketBudget = Object.freeze({
  maxChars: 10_000,
  maxEstimatedTokens: 2_500,
  maxSignals: 24,
  maxOpportunities: 5,
});

const CHARS_PER_TOKEN_ESTIMATE = 4;

const PRIORITY_RANK: Readonly<Record<IntelligencePriority, number>> = {
  critical: 0,
  high: 1,
  normal: 2,
  low: 3,
};

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function parseTimestampMs(value: string): number | undefined {
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

function normalizeBudgetCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function resolveBudget(partial?: Partial<SteeringPacketBudget>): SteeringPacketBudget {
  return {
    maxChars: normalizeBudgetCount(partial?.maxChars, DEFAULT_STEERING_PACKET_BUDGET.maxChars),
    maxEstimatedTokens: normalizeBudgetCount(
      partial?.maxEstimatedTokens,
      DEFAULT_STEERING_PACKET_BUDGET.maxEstimatedTokens,
    ),
    maxSignals: normalizeBudgetCount(partial?.maxSignals, DEFAULT_STEERING_PACKET_BUDGET.maxSignals),
    maxOpportunities: normalizeBudgetCount(partial?.maxOpportunities, DEFAULT_STEERING_PACKET_BUDGET.maxOpportunities),
  };
}

/** Deterministic, edge-portable token estimate from serialized packet text. */
export function estimateSteeringPacketTokens(serialized: string): number {
  if (serialized.length === 0) return 0;
  return Math.ceil(serialized.length / CHARS_PER_TOKEN_ESTIMATE);
}

/** Measures the full serialized size of a SteeringPacket including all metadata. */
export function measureSteeringPacket(packet: SteeringPacket): SteeringPacketSize {
  const serialized = JSON.stringify(packet);
  return {
    chars: serialized.length,
    estimatedTokens: estimateSteeringPacketTokens(serialized),
  };
}

function fitsBudget(size: SteeringPacketSize, budget: SteeringPacketBudget): boolean {
  return size.chars <= budget.maxChars && size.estimatedTokens <= budget.maxEstimatedTokens;
}

function deepFreezeClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    const cloned = value.map((entry) => deepFreezeClone(entry));
    return Object.freeze(cloned) as unknown as T;
  }
  const source = value as Record<string, unknown>;
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    const entry = source[key];
    if (entry !== undefined) {
      cloned[key] = deepFreezeClone(entry);
    }
  }
  return Object.freeze(cloned) as T;
}

function isAuthorizedItem(
  item: ProvenancedIntelligenceItem,
  authority: IntelligenceAuthorityContext,
  allowedDestinations: ReadonlySet<string>,
): boolean {
  const { provenance, audience } = item;
  if (provenance.sessionGeneration !== authority.sessionGeneration) return false;
  if (provenance.authorityFingerprint !== authority.authorityFingerprint) return false;
  if (provenance.partitionKey !== authority.partitionKey) return false;
  if (audience.partitionKey !== authority.partitionKey) return false;
  if (authority.lane === 'organizational' && (audience.scope === 'personal' || audience.scope === 'personal-in-space'))
    return false;
  if (allowedDestinations.size === 0) return false;

  let hasDestinationOverlap = false;
  for (const destination of provenance.permittedDestinations) {
    if (allowedDestinations.has(destination)) {
      hasDestinationOverlap = true;
      break;
    }
  }
  return hasDestinationOverlap;
}

function isItemFresh(item: ProvenancedIntelligenceItem, nowMs: number): boolean {
  const expiresMs = parseTimestampMs(item.expiresAt);
  const validUntilMs = parseTimestampMs(item.provenance.validUntil);
  if (expiresMs === undefined || validUntilMs === undefined) return false;
  return expiresMs > nowMs && validUntilMs > nowMs;
}

function isAuthorizedInspection(
  handle: IntelligenceInspectionHandle,
  authority: IntelligenceAuthorityContext,
): boolean {
  return (
    handle.authorityFingerprint === authority.authorityFingerprint && handle.partitionKey === authority.partitionKey
  );
}

function isInspectionFresh(handle: IntelligenceInspectionHandle, nowMs: number): boolean {
  const expiresMs = parseTimestampMs(handle.expiresAt);
  if (expiresMs === undefined) return false;
  return expiresMs > nowMs;
}

function compareByProvenanceAndId(a: ProvenancedIntelligenceItem, b: ProvenancedIntelligenceItem): number {
  const byContributor = compareCodeUnits(a.provenance.contributorId, b.provenance.contributorId);
  if (byContributor !== 0) return byContributor;
  const byId = compareCodeUnits(a.id, b.id);
  if (byId !== 0) return byId;
  return compareCodeUnits(a.revision, b.revision);
}

function compareDirections(
  a: ProvenancedIntelligenceItem<IntelligenceDirection>,
  b: ProvenancedIntelligenceItem<IntelligenceDirection>,
): number {
  const byPriority = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
  if (byPriority !== 0) return byPriority;
  return compareByProvenanceAndId(a, b);
}

function compareSignals(
  a: ProvenancedIntelligenceItem<IntelligenceSignal>,
  b: ProvenancedIntelligenceItem<IntelligenceSignal>,
): number {
  const aMs = parseTimestampMs(a.observedAt) ?? 0;
  const bMs = parseTimestampMs(b.observedAt) ?? 0;
  if (aMs !== bMs) return bMs - aMs;
  return compareByProvenanceAndId(a, b);
}

function compareInspections(a: IntelligenceInspectionHandle, b: IntelligenceInspectionHandle): number {
  const byContributor = compareCodeUnits(a.contributorId, b.contributorId);
  if (byContributor !== 0) return byContributor;
  return compareCodeUnits(a.handleId, b.handleId);
}

function isDegradedEntryRequired(
  entry: IntelligenceDegradedContributor,
  requiredContributors: ReadonlySet<string>,
): boolean {
  return (entry.requiredFor !== undefined && entry.requiredFor.length > 0) || requiredContributors.has(entry.source);
}

function normalizeDegradedContributors(
  entries: readonly IntelligenceDegradedContributor[],
  requiredContributors: ReadonlySet<string>,
): readonly IntelligenceDegradedContributor[] {
  const merged = new Map<
    string,
    {
      source: string;
      reason: IntelligenceDegradedContributor['reason'];
      requiredFor: Set<string>;
      message?: string;
    }
  >();

  for (const entry of entries) {
    const key = `${entry.source}\0${entry.reason}`;
    const existing = merged.get(key);
    if (existing) {
      if (entry.requiredFor) {
        for (const target of entry.requiredFor) {
          existing.requiredFor.add(target);
        }
      }
      if (existing.message === undefined && entry.message !== undefined) {
        existing.message = entry.message;
      }
      continue;
    }
    merged.set(key, {
      source: entry.source,
      reason: entry.reason,
      requiredFor: new Set(entry.requiredFor ?? []),
      ...(entry.message !== undefined ? { message: entry.message } : {}),
    });
  }

  const normalized: IntelligenceDegradedContributor[] = [];
  for (const entry of merged.values()) {
    const requiredFor = [...entry.requiredFor].sort(compareCodeUnits);
    normalized.push({
      source: entry.source,
      reason: entry.reason,
      ...(requiredFor.length > 0 ? { requiredFor } : {}),
      ...(entry.message !== undefined ? { message: entry.message } : {}),
    });
  }

  normalized.sort((a, b) => {
    const aRequired = isDegradedEntryRequired(a, requiredContributors) ? 0 : 1;
    const bRequired = isDegradedEntryRequired(b, requiredContributors) ? 0 : 1;
    if (aRequired !== bRequired) return aRequired - bRequired;
    const bySource = compareCodeUnits(a.source, b.source);
    if (bySource !== 0) return bySource;
    return compareCodeUnits(a.reason, b.reason);
  });

  return normalized;
}

function itemIdentityKey(item: ProvenancedIntelligenceItem): string {
  return `${item.kind}\0${item.provenance.contributorId}\0${item.id}\0${item.revision}`;
}

function addToIndex(
  index: Map<string, ProvenancedIntelligenceItem[]>,
  key: string,
  item: ProvenancedIntelligenceItem,
): void {
  const list = index.get(key);
  if (list) {
    list.push(item);
  } else {
    index.set(key, [item]);
  }
}

function buildEvidenceIndex(items: readonly ProvenancedIntelligenceItem[]): Map<string, ProvenancedIntelligenceItem[]> {
  const index = new Map<string, ProvenancedIntelligenceItem[]>();
  for (const item of items) {
    addToIndex(index, item.id, item);
    addToIndex(index, `${item.provenance.contributorId}:${item.id}`, item);
    for (const ref of item.references) {
      addToIndex(index, canonicalReferenceKey(ref), item);
      const suppressionKey = canonicalSuppressionRefKey(ref);
      addToIndex(index, suppressionKey, item);
    }
  }
  return index;
}

function isOpportunityDeferredByDegradation(
  opportunity: ProvenancedIntelligenceItem<IntelligenceOpportunity>,
  canonicalKey: string,
  requiredDegraded: readonly IntelligenceDegradedContributor[],
  evidenceItems: readonly ProvenancedIntelligenceItem[],
): boolean {
  if (requiredDegraded.length === 0) return false;
  for (const entry of requiredDegraded) {
    if (entry.source === opportunity.provenance.contributorId) return true;
    const requiredTargets = entry.requiredFor;
    if (requiredTargets && requiredTargets.length > 0) {
      if (
        requiredTargets.includes('*') ||
        requiredTargets.includes(opportunity.id) ||
        requiredTargets.includes(canonicalKey) ||
        requiredTargets.includes(opportunity.intent)
      ) {
        return true;
      }
    }
    for (const evidence of evidenceItems) {
      if (evidence.provenance.contributorId === entry.source) {
        return true;
      }
    }
  }
  return false;
}

function computePacketState(params: {
  readonly opportunitiesCount: number;
  readonly signalsCount: number;
  readonly suppressionsCount: number;
  readonly suppressedOpportunityCount: number;
  readonly suppressedSignalCount: number;
  readonly hasRequiredDegraded: boolean;
}): IntelligencePacketState {
  if (params.opportunitiesCount > 0) return 'actionable';
  if (params.hasRequiredDegraded) return 'deferred-required-degraded';
  if (params.suppressionsCount > 0 || params.suppressedOpportunityCount > 0 || params.suppressedSignalCount > 0) {
    return 'intentional-silence';
  }
  if (params.signalsCount > 0) return 'actionable';
  return 'healthy-silence';
}

function computeValidUntil(
  requestedValidUntil: string | undefined,
  now: string,
  retainedItems: readonly ProvenancedIntelligenceItem[],
): string {
  let minMs = requestedValidUntil !== undefined ? parseTimestampMs(requestedValidUntil) : undefined;
  let minIso = minMs !== undefined ? requestedValidUntil : undefined;

  for (const item of retainedItems) {
    const expiresMs = parseTimestampMs(item.expiresAt);
    if (expiresMs !== undefined && (minMs === undefined || expiresMs < minMs)) {
      minMs = expiresMs;
      minIso = item.expiresAt;
    }
    const provValidMs = parseTimestampMs(item.provenance.validUntil);
    if (provValidMs !== undefined && (minMs === undefined || provValidMs < minMs)) {
      minMs = provValidMs;
      minIso = item.provenance.validUntil;
    }
  }

  return minIso ?? requestedValidUntil ?? now;
}

function createPacketSnapshot(params: {
  readonly packetId: string;
  readonly authority: IntelligenceAuthorityContext;
  readonly state: IntelligencePacketState;
  readonly now: string;
  readonly requestedValidUntil?: string;
  readonly directions: readonly ProvenancedIntelligenceItem<IntelligenceDirection>[];
  readonly signals: readonly ProvenancedIntelligenceItem<IntelligenceSignal>[];
  readonly guidance: readonly ProvenancedIntelligenceItem<IntelligenceGuidance>[];
  readonly opportunities: readonly ProvenancedIntelligenceItem<IntelligenceOpportunity>[];
  readonly suppressions: readonly ProvenancedIntelligenceItem<IntelligenceSuppression>[];
  readonly inspections: readonly IntelligenceInspectionHandle[];
  readonly degradedContributors: readonly IntelligenceDegradedContributor[];
}): SteeringPacket {
  const retainedItems: ProvenancedIntelligenceItem[] = [
    ...params.directions,
    ...params.signals,
    ...params.guidance,
    ...params.opportunities,
    ...params.suppressions,
  ];
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    packetId: params.packetId,
    sessionGeneration: params.authority.sessionGeneration,
    authorityFingerprint: params.authority.authorityFingerprint,
    partitionKey: params.authority.partitionKey,
    lane: params.authority.lane,
    state: params.state,
    collectedAt: params.now,
    validUntil: computeValidUntil(params.requestedValidUntil, params.now, retainedItems),
    directions: params.directions,
    signals: params.signals,
    guidance: params.guidance,
    opportunities: params.opportunities,
    suppressions: params.suppressions,
    inspections: params.inspections,
    degradedContributors: params.degradedContributors,
  };
}

/**
 * Pure, deterministic SteeringPacket assembler.
 *
 * Enforces:
 * - Strict authority isolation (sessionGeneration, authorityFingerprint, partitionKey, lane, destinations)
 * - Expiry checks (invalid or past timestamps fail closed)
 * - Authoritative suppressions win over opportunities, signals, guidance, and directions
 * - Required contributor degradation defers dependent opportunities and prevents healthy-silence
 * - Evidence retention and zero orphan evidenceRefs
 * - Priority reservation: directions -> suppressions -> opportunities (+evidence) -> signals -> guidance -> inspections
 * - Full serialized budget enforcement including metadata
 * - Deeply frozen immutable output packet
 */
export function assembleSteeringPacket(input: SteeringPacketAssemblyInput): SteeringPacketAssemblyResult {
  const budget = resolveBudget(input.budget);
  const nowMs = parseTimestampMs(input.now) ?? Number.NaN;
  const allowedDestinations = new Set(input.authority.permittedDestinations);
  const requiredContributors = new Set(input.requiredContributors ?? []);

  const droppedByReason: Record<SteeringPacketDropReason, number> = {
    'cross-authority': 0,
    expired: 0,
    suppressed: 0,
    'required-degraded': 0,
    'orphan-evidence': 0,
    'over-budget': 0,
  };

  const filterAuthorizedFresh = <T extends ProvenancedIntelligenceItem>(items: readonly T[] | undefined): T[] => {
    if (!items || items.length === 0) return [];
    const kept: T[] = [];
    for (const item of items) {
      if (!isAuthorizedItem(item, input.authority, allowedDestinations)) {
        droppedByReason['cross-authority'] += 1;
        continue;
      }
      if (Number.isNaN(nowMs) || !isItemFresh(item, nowMs)) {
        droppedByReason.expired += 1;
        continue;
      }
      kept.push(item);
    }
    return kept;
  };

  const authorizedDirections = filterAuthorizedFresh(input.directions);
  const authorizedSignals = filterAuthorizedFresh(input.signals);
  const authorizedGuidance = filterAuthorizedFresh(input.guidance);
  const authorizedSuppressions = filterAuthorizedFresh(input.suppressions);

  // Preserve ranked order when rankedOpportunities are supplied.
  const opportunityEntries: Array<{
    readonly canonicalKey: string;
    readonly item: ProvenancedIntelligenceItem<IntelligenceOpportunity>;
  }> = [];
  if (input.rankedOpportunities && input.rankedOpportunities.length > 0) {
    for (const ranked of input.rankedOpportunities) {
      if (!isAuthorizedItem(ranked.item, input.authority, allowedDestinations)) {
        droppedByReason['cross-authority'] += 1;
        continue;
      }
      if (Number.isNaN(nowMs) || !isItemFresh(ranked.item, nowMs)) {
        droppedByReason.expired += 1;
        continue;
      }
      opportunityEntries.push({ canonicalKey: ranked.canonicalKey, item: ranked.item });
    }
  } else if (input.opportunities && input.opportunities.length > 0) {
    const authorizedOps = filterAuthorizedFresh(input.opportunities).sort(compareByProvenanceAndId);
    for (const item of authorizedOps) {
      opportunityEntries.push({ canonicalKey: resolveOpportunityCanonicalKey(item), item });
    }
  }

  // Evaluate authoritative suppressions across all authorized, fresh items.
  const allAuthorizedItems: ProvenancedIntelligenceItem[] = [
    ...authorizedDirections,
    ...authorizedSignals,
    ...authorizedGuidance,
    ...opportunityEntries.map((entry) => entry.item),
    ...authorizedSuppressions,
  ];
  const suppressionEval = evaluateSuppressions(allAuthorizedItems, input.now, input.suppressionOptions);

  const directions = authorizedDirections
    .filter((item) => {
      if (isItemSuppressed(item, suppressionEval)) {
        droppedByReason.suppressed += 1;
        return false;
      }
      return true;
    })
    .sort(compareDirections);

  let suppressedSignalCount = 0;
  const signals = authorizedSignals
    .filter((item) => {
      if (isItemSuppressed(item, suppressionEval)) {
        droppedByReason.suppressed += 1;
        suppressedSignalCount += 1;
        return false;
      }
      return true;
    })
    .sort(compareSignals);

  const guidance = authorizedGuidance
    .filter((item) => {
      if (isItemSuppressed(item, suppressionEval)) {
        droppedByReason.suppressed += 1;
        return false;
      }
      return true;
    })
    .sort(compareByProvenanceAndId);

  const appliedSuppressions = [...suppressionEval.appliedSuppressions].sort(compareByProvenanceAndId);

  let suppressedOpportunityCount = 0;
  const unsuppressedOpportunities = opportunityEntries.filter(({ item }) => {
    if (isItemSuppressed(item, suppressionEval)) {
      droppedByReason.suppressed += 1;
      suppressedOpportunityCount += 1;
      return false;
    }
    return true;
  });

  // Normalize and sort degraded contributors (required first).
  const allDegraded = normalizeDegradedContributors(input.degradedContributors ?? [], requiredContributors);
  const requiredDegraded = allDegraded.filter((entry) => isDegradedEntryRequired(entry, requiredContributors));
  const hasRequiredDegraded = requiredDegraded.length > 0;

  // Filter authorized and fresh inspection handles.
  const validInspections: IntelligenceInspectionHandle[] = [];
  for (const handle of input.inspections ?? []) {
    if (!isAuthorizedInspection(handle, input.authority)) {
      droppedByReason['cross-authority'] += 1;
      continue;
    }
    if (Number.isNaN(nowMs) || !isInspectionFresh(handle, nowMs)) {
      droppedByReason.expired += 1;
      continue;
    }
    validInspections.push(handle);
  }
  validInspections.sort(compareInspections);

  // Build mutable working arrays for bounded packing.
  const keptDegraded: IntelligenceDegradedContributor[] = [];
  const keptDirections: ProvenancedIntelligenceItem<IntelligenceDirection>[] = [];
  const keptSuppressions: ProvenancedIntelligenceItem<IntelligenceSuppression>[] = [];
  const keptOpportunities: ProvenancedIntelligenceItem<IntelligenceOpportunity>[] = [];
  const keptSignals: ProvenancedIntelligenceItem<IntelligenceSignal>[] = [];
  const keptGuidance: ProvenancedIntelligenceItem<IntelligenceGuidance>[] = [];
  const keptInspections: IntelligenceInspectionHandle[] = [];

  const keptSignalKeys = new Set<string>();
  const keptGuidanceKeys = new Set<string>();
  const keptDirectionKeys = new Set<string>();
  const keptSuppressionKeys = new Set<string>();

  const deferredOpportunityIds: string[] = [];
  const orphanOpportunityIds: string[] = [];

  // Track which evidence keys are required by each kept opportunity for rollback on final fit.
  const opportunityExclusiveEvidence: Array<{
    readonly oppIndex: number;
    readonly signalKeys: readonly string[];
    readonly guidanceKeys: readonly string[];
  }> = [];

  const measureWorking = (stateOverride?: IntelligencePacketState): SteeringPacketSize => {
    const state =
      stateOverride ??
      computePacketState({
        opportunitiesCount: keptOpportunities.length,
        signalsCount: keptSignals.length,
        suppressionsCount: appliedSuppressions.length,
        suppressedOpportunityCount,
        suppressedSignalCount,
        hasRequiredDegraded,
      });
    return measureSteeringPacket(
      createPacketSnapshot({
        packetId: input.packetId,
        authority: input.authority,
        state,
        now: input.now,
        requestedValidUntil: input.validUntil,
        directions: keptDirections,
        signals: keptSignals,
        guidance: keptGuidance,
        opportunities: keptOpportunities,
        suppressions: keptSuppressions,
        inspections: keptInspections,
        degradedContributors: keptDegraded,
      }),
    );
  };

  // Reserve space using the longest state literal so final metadata fits.
  const WORST_CASE_STATE: IntelligencePacketState = 'deferred-required-degraded';

  // 0. Degraded contributor metadata (required first).
  for (const entry of allDegraded) {
    keptDegraded.push(entry);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptDegraded.pop();
      droppedByReason['over-budget'] += 1;
    }
  }

  // 1. Directions (highest priority content).
  for (const dir of directions) {
    keptDirections.push(dir);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptDirections.pop();
      droppedByReason['over-budget'] += 1;
      continue;
    }
    keptDirectionKeys.add(itemIdentityKey(dir));
  }

  // 2. Authoritative suppressions (reserved ahead of opportunities, signals, and guidance).
  for (const suppression of appliedSuppressions) {
    keptSuppressions.push(suppression);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptSuppressions.pop();
      droppedByReason['over-budget'] += 1;
      continue;
    }
    keptSuppressionKeys.add(itemIdentityKey(suppression));
  }

  // Build evidence index over all surviving authorized, unsuppressed non-opportunity items.
  const survivingEvidenceIndex = buildEvidenceIndex([...directions, ...signals, ...guidance, ...appliedSuppressions]);

  // 3. Ranked opportunities bundled atomically with their supporting evidence.
  for (const { canonicalKey, item: opportunity } of unsuppressedOpportunities) {
    const resolvedItems: ProvenancedIntelligenceItem[] = [];
    const seenResolvedKeys = new Set<string>();
    let hasOrphanRef = false;

    for (const ref of opportunity.evidenceRefs) {
      const matches = survivingEvidenceIndex.get(ref);
      if (!matches || matches.length === 0) {
        hasOrphanRef = true;
        break;
      }
      // Prefer a match that is already kept; otherwise deterministically pick the first match.
      let chosen = matches[0]!;
      for (const candidate of matches) {
        const key = itemIdentityKey(candidate);
        if (
          keptDirectionKeys.has(key) ||
          keptSuppressionKeys.has(key) ||
          keptSignalKeys.has(key) ||
          keptGuidanceKeys.has(key)
        ) {
          chosen = candidate;
          break;
        }
      }
      const chosenKey = itemIdentityKey(chosen);
      if (!seenResolvedKeys.has(chosenKey)) {
        seenResolvedKeys.add(chosenKey);
        resolvedItems.push(chosen);
      }
    }

    if (hasOrphanRef) {
      orphanOpportunityIds.push(opportunity.id);
      droppedByReason['orphan-evidence'] += 1;
      continue;
    }

    if (isOpportunityDeferredByDegradation(opportunity, canonicalKey, requiredDegraded, resolvedItems)) {
      deferredOpportunityIds.push(opportunity.id);
      droppedByReason['required-degraded'] += 1;
      continue;
    }

    if (keptOpportunities.length >= budget.maxOpportunities) {
      droppedByReason['over-budget'] += 1;
      continue;
    }

    // Directions/suppressions required as evidence must already be retained.
    let missingReservedEvidence = false;
    const signalsToAdd: ProvenancedIntelligenceItem<IntelligenceSignal>[] = [];
    const guidanceToAdd: ProvenancedIntelligenceItem<IntelligenceGuidance>[] = [];

    for (const evidence of resolvedItems) {
      const key = itemIdentityKey(evidence);
      if (evidence.kind === 'direction') {
        if (!keptDirectionKeys.has(key)) {
          missingReservedEvidence = true;
          break;
        }
      } else if (evidence.kind === 'suppression') {
        if (!keptSuppressionKeys.has(key)) {
          missingReservedEvidence = true;
          break;
        }
      } else if (evidence.kind === 'signal') {
        if (!keptSignalKeys.has(key)) {
          signalsToAdd.push(evidence);
        }
      } else if (evidence.kind === 'guidance') {
        if (!keptGuidanceKeys.has(key)) {
          guidanceToAdd.push(evidence);
        }
      }
    }

    if (missingReservedEvidence) {
      orphanOpportunityIds.push(opportunity.id);
      droppedByReason['over-budget'] += 1;
      continue;
    }

    if (keptSignals.length + signalsToAdd.length > budget.maxSignals) {
      droppedByReason['over-budget'] += 1;
      continue;
    }

    // Tentatively commit opportunity + supporting signals/guidance atomically.
    const prevOppLen = keptOpportunities.length;
    const prevSigLen = keptSignals.length;
    const prevGuidLen = keptGuidance.length;

    keptOpportunities.push(opportunity);
    for (const sig of signalsToAdd) {
      keptSignals.push(sig);
      keptSignalKeys.add(itemIdentityKey(sig));
    }
    for (const guide of guidanceToAdd) {
      keptGuidance.push(guide);
      keptGuidanceKeys.add(itemIdentityKey(guide));
    }

    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptOpportunities.length = prevOppLen;
      keptSignals.length = prevSigLen;
      keptGuidance.length = prevGuidLen;
      for (const sig of signalsToAdd) keptSignalKeys.delete(itemIdentityKey(sig));
      for (const guide of guidanceToAdd) keptGuidanceKeys.delete(itemIdentityKey(guide));
      droppedByReason['over-budget'] += 1;
      continue;
    }

    opportunityExclusiveEvidence.push({
      oppIndex: prevOppLen,
      signalKeys: signalsToAdd.map(itemIdentityKey),
      guidanceKeys: guidanceToAdd.map(itemIdentityKey),
    });
  }

  // 4. Remaining standalone signals (not already pulled in as opportunity evidence).
  const opportunityEvidenceSignalKeys = new Set<string>(keptSignalKeys);
  for (const sig of signals) {
    const key = itemIdentityKey(sig);
    if (keptSignalKeys.has(key)) continue;
    if (keptSignals.length >= budget.maxSignals) {
      droppedByReason['over-budget'] += 1;
      continue;
    }
    keptSignals.push(sig);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptSignals.pop();
      droppedByReason['over-budget'] += 1;
      continue;
    }
    keptSignalKeys.add(key);
  }

  // 5. Optional guidance.
  const opportunityEvidenceGuidanceKeys = new Set<string>(keptGuidanceKeys);
  for (const guide of guidance) {
    const key = itemIdentityKey(guide);
    if (keptGuidanceKeys.has(key)) continue;
    keptGuidance.push(guide);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptGuidance.pop();
      droppedByReason['over-budget'] += 1;
      continue;
    }
    keptGuidanceKeys.add(key);
  }

  // 6. Valid inspection handles.
  for (const handle of validInspections) {
    keptInspections.push(handle);
    if (!fitsBudget(measureWorking(WORST_CASE_STATE), budget)) {
      keptInspections.pop();
      droppedByReason['over-budget'] += 1;
    }
  }

  // Final state calculation and exact serialized budget enforcement.
  let finalState = computePacketState({
    opportunitiesCount: keptOpportunities.length,
    signalsCount: keptSignals.length,
    suppressionsCount: appliedSuppressions.length,
    suppressedOpportunityCount,
    suppressedSignalCount,
    hasRequiredDegraded,
  });

  const buildFinalPacket = (): SteeringPacket =>
    createPacketSnapshot({
      packetId: input.packetId,
      authority: input.authority,
      state: finalState,
      now: input.now,
      requestedValidUntil: input.validUntil,
      directions: keptDirections,
      signals: keptSignals,
      guidance: keptGuidance,
      opportunities: keptOpportunities,
      suppressions: keptSuppressions,
      inspections: keptInspections,
      degradedContributors: keptDegraded,
    });

  let finalPacket = buildFinalPacket();
  let finalSize = measureSteeringPacket(finalPacket);

  while (!fitsBudget(finalSize, budget)) {
    if (keptInspections.length > 0) {
      keptInspections.pop();
      droppedByReason['over-budget'] += 1;
    } else if (
      keptGuidance.length > 0 &&
      !opportunityEvidenceGuidanceKeys.has(itemIdentityKey(keptGuidance[keptGuidance.length - 1]!))
    ) {
      keptGuidance.pop();
      droppedByReason['over-budget'] += 1;
    } else if (
      keptSignals.length > 0 &&
      !opportunityEvidenceSignalKeys.has(itemIdentityKey(keptSignals[keptSignals.length - 1]!))
    ) {
      keptSignals.pop();
      droppedByReason['over-budget'] += 1;
    } else if (keptOpportunities.length > 0) {
      keptOpportunities.pop();
      const evidence = opportunityExclusiveEvidence.pop();
      if (evidence) {
        for (const sigKey of evidence.signalKeys) {
          const idx = keptSignals.findIndex((item) => itemIdentityKey(item) === sigKey);
          if (idx >= 0) keptSignals.splice(idx, 1);
          keptSignalKeys.delete(sigKey);
        }
        for (const guideKey of evidence.guidanceKeys) {
          const idx = keptGuidance.findIndex((item) => itemIdentityKey(item) === guideKey);
          if (idx >= 0) keptGuidance.splice(idx, 1);
          keptGuidanceKeys.delete(guideKey);
        }
      }
      droppedByReason['over-budget'] += 1;
    } else if (keptGuidance.length > 0) {
      keptGuidance.pop();
      droppedByReason['over-budget'] += 1;
    } else if (keptSignals.length > 0) {
      keptSignals.pop();
      droppedByReason['over-budget'] += 1;
    } else if (keptSuppressions.length > 0) {
      keptSuppressions.pop();
      droppedByReason['over-budget'] += 1;
    } else if (keptDirections.length > 0) {
      keptDirections.pop();
      droppedByReason['over-budget'] += 1;
    } else if (keptDegraded.length > 0) {
      keptDegraded.pop();
      droppedByReason['over-budget'] += 1;
    } else {
      break;
    }

    finalState = computePacketState({
      opportunitiesCount: keptOpportunities.length,
      signalsCount: keptSignals.length,
      suppressionsCount: appliedSuppressions.length,
      suppressedOpportunityCount,
      suppressedSignalCount,
      hasRequiredDegraded,
    });
    finalPacket = buildFinalPacket();
    finalSize = measureSteeringPacket(finalPacket);
  }

  const frozenPacket = deepFreezeClone(finalPacket);
  const frozenMeta = deepFreezeClone({
    chars: finalSize.chars,
    estimatedTokens: finalSize.estimatedTokens,
    budget,
    droppedByReason,
    suppressedOpportunityCount,
    suppressedSignalCount,
    deferredOpportunityIds,
    orphanOpportunityIds,
  });

  return Object.freeze({
    packet: frozenPacket,
    meta: frozenMeta,
  });
}

export function createSteeringPacketAssembler(defaultBudget?: Partial<SteeringPacketBudget>): SteeringPacketAssembler {
  const baseBudget = resolveBudget(defaultBudget);
  return {
    defaultState: 'healthy-silence',
    assemble(input) {
      return assembleSteeringPacket({
        ...input,
        budget: {
          ...baseBudget,
          ...input.budget,
        },
      });
    },
  };
}
