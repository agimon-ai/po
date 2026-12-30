import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceSignal,
} from '@agimon-ai/po-core/intelligence';

import type { SpaceArtifactProjectionItem, SpaceInspectionProjection } from '../spaceInspection';

export const PO_SPACE_INTELLIGENCE_CONTRIBUTOR_ID = 'po-space.artifact-readiness';
export const PO_SPACE_INTELLIGENCE_CONTRIBUTOR_VERSION = '1.0.0';
export const PO_SPACE_DEFAULT_SIGNAL_TTL_MS = 10 * 60 * 1000;
export const PO_SPACE_MAX_SIGNALS = 20;

export interface SpaceIntelligenceContributorOptions {
  readonly projection: SpaceInspectionProjection;
  readonly isActive?: () => boolean;
  readonly signalTtlMs?: number;
  readonly maxSignalCount?: number;
}

function buildAudience(
  authority: IntelligenceAuthorityContext,
  item: SpaceArtifactProjectionItem,
): IntelligenceAudience {
  if (item.partitionKind === 'personal-in-space') {
    return {
      scope: 'personal-in-space',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
      ...(authority.seatId ? { seatId: authority.seatId } : {}),
    };
  }
  const scope =
    authority.lane === 'private'
      ? 'personal'
      : authority.seatId
        ? 'org-seat'
        : authority.workspaceId
          ? 'workspace'
          : 'personal';
  return {
    scope,
    partitionKey: authority.partitionKey,
    ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    ...(authority.seatId ? { seatId: authority.seatId } : {}),
  };
}

function signalSummary(item: SpaceArtifactProjectionItem): string {
  const linkLabel = `${item.linkKind} ${item.linkId}`;
  if (item.status === 'ready') {
    return `Linked artifact ${item.spaceId}/${item.path} is review-ready for ${linkLabel}.`;
  }
  if (item.status === 'missing') {
    return `Linked artifact ${item.spaceId}/${item.path} is missing for ${linkLabel}.`;
  }
  return `Linked artifact ${item.spaceId}/${item.path} is unavailable for ${linkLabel}.`;
}

function toSignal(
  authority: IntelligenceAuthorityContext,
  item: SpaceArtifactProjectionItem,
  observedAt: string,
  expiresAt: string,
): IntelligenceSignal {
  const revision = item.revision ?? item.status;
  const resourceId = `${item.spaceId}/${item.path}`;
  return {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    id: `po-space:artifact:${item.linkKind}:${item.linkId}:${item.spaceId}:${item.path}`,
    revision,
    observedAt,
    expiresAt,
    audience: buildAudience(authority, item),
    references: [
      {
        namespace: 'space',
        resourceType: 'artifact',
        resourceId,
        revision,
      },
      {
        namespace: item.linkKind,
        resourceType: item.linkKind,
        resourceId: item.linkId,
        revision,
      },
    ],
    correlationKeys: [
      {
        namespace: item.linkKind,
        kind: item.linkKind,
        value: item.linkId,
      },
    ],
    kind: 'signal',
    signalType: 'space.artifact.review-readiness',
    state: item.reviewReadiness,
    summary: signalSummary(item),
    ...(item.size !== undefined ? { measurement: { value: item.size, unit: 'bytes' } } : {}),
  };
}

/**
 * Creates the read-only Po Space intelligence contributor emitting caller-resolved
 * artifact revision and review-readiness signals for explicitly linked tasks and objectives.
 */
export function createSpaceIntelligenceContributor(
  options: SpaceIntelligenceContributorOptions,
): IntelligenceContributorDefinition<readonly ['signal', 'inspection']> {
  const ttlMs = Math.max(1_000, Math.floor(options.signalTtlMs ?? PO_SPACE_DEFAULT_SIGNAL_TTL_MS));
  const maxSignalCount = Math.min(Math.max(1, Math.floor(options.maxSignalCount ?? PO_SPACE_MAX_SIGNALS)), 50);

  return defineIntelligenceContributor({
    id: PO_SPACE_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Space Artifact Readiness',
    version: PO_SPACE_INTELLIGENCE_CONTRIBUTOR_VERSION,
    description:
      'Read-only artifact revision and review-readiness signals for explicitly linked tasks and objectives, honoring nested Personal Space isolation.',
    families: ['signal', 'inspection'] as const,
    supportsDelta: false,
    maxSignalCount,
    inspections: [
      {
        namespace: 'space',
        operation: 'artifacts',
        argumentSchema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            linkKind: { type: 'string', enum: ['task', 'objective'] },
            linkId: { type: 'string', minLength: 1 },
            spaceId: { type: 'string', minLength: 1 },
            maxItems: { type: 'integer', minimum: 1, maximum: 50 },
          },
        },
        resultSchema: {
          type: 'object',
          required: ['status', 'items'],
          properties: {
            status: { type: 'string', enum: ['ok', 'empty', 'unavailable'] },
            items: { type: 'array' },
            truncated: { type: 'boolean' },
            reason: { type: 'string' },
          },
        },
        limits: { maxCalls: 4, maxBytes: 16_384, timeoutMs: 2_500 },
        appliesTo: [],
      },
    ],
    async collect(context): Promise<IntelligenceDeltaBatch> {
      if (context.signal.aborted || (options.isActive && !options.isActive())) {
        return { items: [], isDelta: false };
      }

      const projection = await options.projection.read({
        authority: context.authority,
        signal: context.signal,
        maxItems: maxSignalCount,
      });

      if (context.signal.aborted || projection.status !== 'ok') {
        return { items: [], isDelta: false };
      }

      const observedMs = Date.parse(context.now);
      const safeNowMs = Number.isFinite(observedMs) ? observedMs : Date.now();
      const observedAt = new Date(safeNowMs).toISOString();
      const expiresAt = new Date(safeNowMs + ttlMs).toISOString();

      const items: IntelligenceSignal[] = [];
      for (const item of projection.items) {
        // Never leak denied or unauthorized personal-in-space items into proactive signals.
        if (item.status === 'unavailable' && item.partitionKind === 'personal-in-space') {
          continue;
        }
        items.push(toSignal(context.authority, item, observedAt, expiresAt));
        if (items.length >= maxSignalCount) break;
      }

      return { items, isDelta: false };
    },
  });
}
