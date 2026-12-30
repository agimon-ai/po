import type {
  IntelligenceAudience,
  IntelligenceAudienceScope,
  IntelligenceOpportunity,
  IntelligenceReference,
  ProvenancedIntelligenceItem,
  TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import type {
  CorrelatedOpportunityGroup,
  CorrelationEvaluationResult,
  DiscardedCorrelatedGroup,
  IntelligenceCorrelator,
} from './types';

export type {
  CorrelatedOpportunityGroup,
  CorrelationEvaluationResult,
  DiscardedCorrelatedGroup,
  IntelligenceCorrelator,
} from './types';

const AUDIENCE_STRICTNESS: Record<IntelligenceAudienceScope, number> = {
  personal: 0,
  'personal-in-space': 1,
  workspace: 2,
  'org-seat': 3,
};

function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Formats a typed correlation key into a collision-free canonical string.
 * Segment values are URI-encoded so embedded delimiters cannot forge equality.
 */
export function canonicalCorrelationKey(key: TypedCorrelationKey): string {
  return `key:${encodeSegment(key.namespace)}:${encodeSegment(key.kind)}:${encodeSegment(key.value)}`;
}

/**
 * Formats an intelligence reference into a revision-agnostic canonical string
 * suitable for correlating updates to the same underlying resource.
 */
export function canonicalReferenceKey(ref: IntelligenceReference): string {
  const base = `ref:${encodeSegment(ref.namespace)}:${encodeSegment(ref.resourceType)}:${encodeSegment(ref.resourceId)}`;
  return ref.windowId === undefined ? base : `${base}@${encodeSegment(ref.windowId)}`;
}

/**
 * Formats a contributor-scoped fallback identity when an item declares neither
 * typed correlation keys nor references. Never merges across contributors.
 */
export function canonicalContributorItemKey(contributorId: string, itemId: string): string {
  return `item:${encodeSegment(contributorId)}:${encodeSegment(itemId)}`;
}

/**
 * Extracts deduplicated, lexicographically sorted correlation keys for an item.
 * Falls back to a contributor-scoped item key if no typed keys or references exist.
 */
export function extractItemCorrelationKeys(item: ProvenancedIntelligenceItem): readonly string[] {
  const keys = new Set<string>();
  if (item.correlationKeys) {
    for (const key of item.correlationKeys) {
      keys.add(canonicalCorrelationKey(key));
    }
  }
  for (const ref of item.references) {
    keys.add(canonicalReferenceKey(ref));
  }
  if (keys.size === 0) {
    keys.add(canonicalContributorItemKey(item.provenance.contributorId, item.id));
  }
  return [...keys].sort(compareCodeUnits);
}

/**
 * Computes the sorted, deduplicated intersection of permitted destination sets.
 * Returns an empty array when any input set is empty or no destination is shared.
 */
export function intersectDestinations(destinationSets: readonly (readonly string[])[]): readonly string[] {
  if (destinationSets.length === 0) return [];
  let intersection = new Set<string>(destinationSets[0]);
  if (intersection.size === 0) return [];
  for (let i = 1; i < destinationSets.length; i += 1) {
    const current = new Set<string>(destinationSets[i]);
    const next = new Set<string>();
    for (const dest of intersection) {
      if (current.has(dest)) next.add(dest);
    }
    intersection = next;
    if (intersection.size === 0) return [];
  }
  return [...intersection].sort(compareCodeUnits);
}

function compareAudiences(a: IntelligenceAudience, b: IntelligenceAudience): number {
  const scopeDiff = AUDIENCE_STRICTNESS[a.scope] - AUDIENCE_STRICTNESS[b.scope];
  if (scopeDiff !== 0) return scopeDiff;
  const partDiff = compareCodeUnits(a.partitionKey ?? '', b.partitionKey ?? '');
  if (partDiff !== 0) return partDiff;
  const wsDiff = compareCodeUnits(a.workspaceId ?? '', b.workspaceId ?? '');
  if (wsDiff !== 0) return wsDiff;
  return compareCodeUnits(a.seatId ?? '', b.seatId ?? '');
}

/**
 * Selects the most restrictive audience from a non-empty list of audiences.
 * Ordering: personal < personal-in-space < workspace < org-seat.
 */
export function mostRestrictiveAudience(audiences: readonly IntelligenceAudience[]): IntelligenceAudience {
  const first = audiences[0];
  if (!first) {
    throw new RangeError('mostRestrictiveAudience requires at least one audience');
  }
  let best = first;
  for (let i = 1; i < audiences.length; i += 1) {
    const candidate = audiences[i];
    if (candidate && compareAudiences(candidate, best) < 0) {
      best = candidate;
    }
  }
  return {
    scope: best.scope,
    ...(best.partitionKey !== undefined ? { partitionKey: best.partitionKey } : {}),
    ...(best.workspaceId !== undefined ? { workspaceId: best.workspaceId } : {}),
    ...(best.seatId !== undefined ? { seatId: best.seatId } : {}),
  };
}

function compareProvenancedItems(a: ProvenancedIntelligenceItem, b: ProvenancedIntelligenceItem): number {
  const contributorDiff = compareCodeUnits(a.provenance.contributorId, b.provenance.contributorId);
  if (contributorDiff !== 0) return contributorDiff;
  const kindDiff = compareCodeUnits(a.kind, b.kind);
  if (kindDiff !== 0) return kindDiff;
  const idDiff = compareCodeUnits(a.id, b.id);
  if (idDiff !== 0) return idDiff;
  return compareCodeUnits(a.revision, b.revision);
}

class UnionFind {
  private readonly parent: number[];

  constructor(size: number) {
    this.parent = Array.from({ length: size }, (_, i) => i);
  }

  find(index: number): number {
    let root = index;
    while (this.parent[root] !== root) {
      root = this.parent[root] ?? root;
    }
    let current = index;
    while (this.parent[current] !== root) {
      const next = this.parent[current] ?? root;
      this.parent[current] = root;
      current = next;
    }
    return root;
  }

  union(a: number, b: number): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA === rootB) return;
    if (rootA < rootB) {
      this.parent[rootB] = rootA;
    } else {
      this.parent[rootA] = rootB;
    }
  }
}

/**
 * Correlates pre-authorized intelligence items across contributors via shared
 * typed correlation keys or canonical references, returning both retained groups
 * and any groups discarded for having an empty destination intersection.
 */
export function correlateIntelligenceItemsWithDetails(
  items: readonly ProvenancedIntelligenceItem[],
): CorrelationEvaluationResult {
  if (items.length === 0) {
    return { groups: [], discardedGroups: [] };
  }

  const uf = new UnionFind(items.length);
  const keyOwner = new Map<string, number>();
  const itemKeys: readonly (readonly string[])[] = items.map((item, index) => {
    const keys = extractItemCorrelationKeys(item);
    for (const key of keys) {
      const existing = keyOwner.get(key);
      if (existing === undefined) {
        keyOwner.set(key, index);
      } else {
        uf.union(existing, index);
      }
    }
    return keys;
  });

  const componentMembers = new Map<number, number[]>();
  for (let i = 0; i < items.length; i += 1) {
    const root = uf.find(i);
    const bucket = componentMembers.get(root);
    if (bucket) {
      bucket.push(i);
    } else {
      componentMembers.set(root, [i]);
    }
  }

  const groups: CorrelatedOpportunityGroup[] = [];
  const discardedGroups: DiscardedCorrelatedGroup[] = [];

  for (const memberIndices of componentMembers.values()) {
    const memberItems = memberIndices
      .map((index) => items[index])
      .filter((item): item is ProvenancedIntelligenceItem => item !== undefined)
      .sort(compareProvenancedItems);

    const matchedKeySet = new Set<string>();
    const contributorIdSet = new Set<string>();
    for (const index of memberIndices) {
      const keys = itemKeys[index];
      if (keys) {
        for (const key of keys) matchedKeySet.add(key);
      }
      const item = items[index];
      if (item) contributorIdSet.add(item.provenance.contributorId);
    }

    const matchedKeys = [...matchedKeySet].sort(compareCodeUnits);
    const contributorIds = [...contributorIdSet].sort(compareCodeUnits);
    const canonicalKey = matchedKeys[0] ?? '';
    const permittedDestinations = intersectDestinations(
      memberItems.map((item) => item.provenance.permittedDestinations),
    );

    if (permittedDestinations.length === 0) {
      discardedGroups.push({
        canonicalKey,
        items: memberItems,
        contributorIds,
        matchedKeys,
        reason: 'empty-destination-intersection',
      });
      continue;
    }

    const candidate = memberItems.find(
      (item): item is ProvenancedIntelligenceItem<IntelligenceOpportunity> => item.kind === 'opportunity',
    );
    const audience = mostRestrictiveAudience(memberItems.map((item) => item.audience));

    groups.push({
      canonicalKey,
      items: memberItems,
      ...(candidate !== undefined ? { candidate } : {}),
      permittedDestinations,
      audience,
      contributorIds,
      matchedKeys,
    });
  }

  groups.sort((a, b) => compareCodeUnits(a.canonicalKey, b.canonicalKey));
  discardedGroups.sort((a, b) => compareCodeUnits(a.canonicalKey, b.canonicalKey));

  return { groups, discardedGroups };
}

/**
 * Pure entry point: correlates pre-authorized intelligence items across plugins
 * and drops groups whose destination intersection is empty.
 */
export function correlateIntelligenceItems(
  items: readonly ProvenancedIntelligenceItem[],
): readonly CorrelatedOpportunityGroup[] {
  return correlateIntelligenceItemsWithDetails(items).groups;
}

/**
 * Creates a stateless `IntelligenceCorrelator` implementing typed cross-plugin
 * correlation with strict destination intersection and audience restriction.
 */
export function createIntelligenceCorrelator(): IntelligenceCorrelator {
  return {
    correlate: correlateIntelligenceItems,
    correlateWithDetails: correlateIntelligenceItemsWithDetails,
  };
}
