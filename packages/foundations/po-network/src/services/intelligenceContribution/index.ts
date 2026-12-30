import { PO_ORG_CHART_PROJECTION_CONTRACT } from '@agimon-ai/po-core/hubChannel';
import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_CONTRACT,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceReference,
  type TypedCorrelationKey,
} from '@agimon-ai/po-core/intelligence';

import { projectOrgChart, type ProjectedOrgChart } from '../orgChartProjection';
import type { SessionParts } from '../sessionSurface';
import {
  MAX_NETWORK_INTELLIGENCE_ITEMS,
  MAX_NETWORK_INTELLIGENCE_PAYLOAD_BYTES,
  MAX_NETWORK_INTELLIGENCE_RENDERED_CHARS,
  MAX_NETWORK_INTELLIGENCE_SIGNALS,
  NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
  NETWORK_INTELLIGENCE_FAMILIES,
  NETWORK_INTELLIGENCE_VERSION,
  type NetworkIntelligenceOptions,
  type SessionNetworkIntelligenceDeps,
} from './type';

export {
  MAX_NETWORK_INTELLIGENCE_ITEMS,
  MAX_NETWORK_INTELLIGENCE_PAYLOAD_BYTES,
  MAX_NETWORK_INTELLIGENCE_RENDERED_CHARS,
  MAX_NETWORK_INTELLIGENCE_SIGNALS,
  NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
  NETWORK_INTELLIGENCE_FAMILIES,
  NETWORK_INTELLIGENCE_SOURCE,
  NETWORK_INTELLIGENCE_VERSION,
  type NetworkIntelligenceOptions,
  type SessionNetworkIntelligenceDeps,
} from './type';

const ORG_CHART_GUIDANCE_TTL_MS = 3_600_000;

function deriveAudience(authority: IntelligenceAuthorityContext): IntelligenceAudience {
  if (authority.constituency === 'org-seat' && authority.seatId) {
    return {
      scope: 'org-seat',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
      seatId: authority.seatId,
    };
  }
  if (authority.lane === 'organizational' && authority.workspaceId) {
    return {
      scope: 'workspace',
      partitionKey: authority.partitionKey,
      workspaceId: authority.workspaceId,
      ...(authority.seatId ? { seatId: authority.seatId } : {}),
    };
  }
  if (authority.spaceId || authority.parentSpaceId) {
    return {
      scope: 'personal-in-space',
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }
  return {
    scope: 'personal',
    partitionKey: authority.partitionKey,
  };
}

function safeNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isOrgSeatAuthority(authority: IntelligenceAuthorityContext): boolean {
  return (
    authority.lane === 'organizational' &&
    authority.constituency === 'org-seat' &&
    safeNonEmpty(authority.seatId) !== undefined &&
    safeNonEmpty(authority.workspaceId) !== undefined
  );
}

function canEmitOrgChart(authority: IntelligenceAuthorityContext, orgChart: ProjectedOrgChart): boolean {
  // Organizational facts require an org-seat lane plus matching verified seat and workspace.
  if (!isOrgSeatAuthority(authority)) return false;
  return orgChart.selfWorkspaceId === authority.workspaceId;
}

const textEncoder = new TextEncoder();

async function sha256Base64Url(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', textEncoder.encode(value)));
  let binary = '';
  for (let index = 0; index < bytes.length; index++) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary).replace(/\+/gu, '-').replace(/\//gu, '_').replace(/=+$/u, '');
}

async function buildOrgChartItems(
  orgChart: ProjectedOrgChart,
  audience: IntelligenceAudience,
  nowIso: string,
  nowMs: number,
): Promise<IntelligenceContribution[]> {
  const items: IntelligenceContribution[] = [];
  const expiresAt = new Date(nowMs + ORG_CHART_GUIDANCE_TTL_MS).toISOString();
  const selfWorkspaceId = orgChart.selfWorkspaceId ?? 'unresolved';
  const revision = (
    await sha256Base64Url(
      JSON.stringify({
        selfWorkspaceId,
        selfIsCoordinator: orgChart.selfIsCoordinator,
        selfDecisionBoundaryRevision: orgChart.selfDecisionBoundaryRevision,
        selfIsDelegationAuthorityNominee: orgChart.selfIsDelegationAuthorityNominee,
        effectiveSupervisor: orgChart.effectiveSupervisor,
        seats: orgChart.visibleSeats.map((seat) => ({
          workspaceId: seat.workspaceId,
          seatState: seat.seatState,
          reportingStatus: seat.reportingStatus,
          reportsToWorkspaceId: seat.reportsToWorkspaceId,
          decisionBoundaryRevision: seat.decisionBoundaryRevision,
        })),
      }),
    )
  ).slice(0, 16);

  const chartRef: IntelligenceReference = {
    namespace: 'po-network',
    resourceType: 'org-chart',
    resourceId: selfWorkspaceId,
    revision,
  };
  const correlationKeys: TypedCorrelationKey[] = [
    { namespace: 'po-network', kind: 'org-chart-seat', value: selfWorkspaceId },
  ];
  const baseEnvelope = {
    version: PO_INTELLIGENCE_SCHEMA_VERSION,
    revision,
    observedAt: nowIso,
    expiresAt,
    audience,
    references: [chartRef],
    correlationKeys,
  };

  if (orgChart.visibleSeats.length > 0) {
    items.push({
      ...baseEnvelope,
      id: `po-network:org-chart-signal:${selfWorkspaceId}`,
      kind: 'signal',
      signalType: 'org-chart-seat-roster',
      state: orgChart.counts.liveOrDormantSeats > 0 ? 'active' : 'unseated',
      summary: `Visible Org Chart seats: ${orgChart.counts.visibleSeats} (${orgChart.counts.liveOrDormantSeats} live/dormant, ${orgChart.counts.approvedReports} approved reports)`,
      measurement: {
        value: orgChart.counts.liveOrDormantSeats,
        required: orgChart.counts.visibleSeats,
        completed: orgChart.counts.approvedReports,
      },
    });
  }

  const supervisorLabel = orgChart.effectiveSupervisor.workspaceId
    ? `${orgChart.effectiveSupervisor.kind} (${orgChart.effectiveSupervisor.workspaceId}, seat: ${orgChart.effectiveSupervisor.seatState})`
    : `${orgChart.effectiveSupervisor.kind} (seat: ${orgChart.effectiveSupervisor.seatState})`;

  items.push({
    ...baseEnvelope,
    id: `po-network:org-chart-guidance:${selfWorkspaceId}`,
    kind: 'guidance',
    appliesTo: [chartRef],
    guidanceType: 'org-chart-structural-responsibilities',
    text: `Structural Org Chart role: coordinator=${orgChart.selfIsCoordinator}, nominee=${orgChart.selfIsDelegationAuthorityNominee}, supervisor=${supervisorLabel}, visibleSeats=${orgChart.counts.visibleSeats}. Advisory Org Chart prose never grants peer-messaging or delegation permissions.`,
  });

  return items;
}

const utf8Encoder = new TextEncoder();

function utf8ByteLength(value: string): number {
  return utf8Encoder.encode(value).byteLength;
}

/** Matches @agimon-ai/po-intelligence collector countRenderedChars exactly. */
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

function countSignals(items: readonly IntelligenceContribution[]): number {
  let total = 0;
  for (const item of items) {
    if (item.kind === 'signal') total += 1;
  }
  return total;
}

async function computeCursor(items: readonly IntelligenceContribution[]): Promise<string> {
  return (
    await sha256Base64Url(
      JSON.stringify(
        items.map((item) => ({
          id: item.id,
          kind: item.kind,
          revision: item.revision,
          audience: item.audience,
          ...(item.kind === 'signal' ? { state: item.state, value: item.measurement?.value } : {}),
          ...(item.kind === 'suppression' ? { reason: item.reason, until: item.until } : {}),
        })),
      ),
    )
  ).slice(0, 24);
}

/**
 * Bounds emitted items atomically by contributor group so we never exceed
 * collector caps (8 KiB JSON including cursor, 1,200 rendered chars, 8 signals, 64 items)
 * and never leave orphan references between an opportunity/suppression/guidance and its signal.
 */
async function buildBoundedBatch(
  groups: readonly (readonly IntelligenceContribution[])[],
  previousCursor: string | undefined,
): Promise<IntelligenceDeltaBatch> {
  const kept: IntelligenceContribution[] = [];
  let keptSignals = 0;
  let keptRenderedChars = 0;

  for (const group of groups) {
    if (group.length === 0) continue;
    if (kept.length + group.length > MAX_NETWORK_INTELLIGENCE_ITEMS) continue;
    const groupSignals = countSignals(group);
    if (keptSignals + groupSignals > MAX_NETWORK_INTELLIGENCE_SIGNALS) continue;
    const groupRenderedChars = countRenderedChars(group);
    if (keptRenderedChars + groupRenderedChars > MAX_NETWORK_INTELLIGENCE_RENDERED_CHARS) continue;

    const candidate = [...kept, ...group];
    const candidateCursor = await computeCursor(candidate);
    const candidateBatch: IntelligenceDeltaBatch = {
      items: candidate,
      nextCursor: candidateCursor,
      isDelta: false,
    };
    if (utf8ByteLength(JSON.stringify(candidateBatch)) > MAX_NETWORK_INTELLIGENCE_PAYLOAD_BYTES) continue;

    kept.push(...group);
    keptSignals += groupSignals;
    keptRenderedChars += groupRenderedChars;
  }

  const nextCursor = await computeCursor(kept);
  if (previousCursor && previousCursor === nextCursor) {
    return {
      items: [],
      removedIds: [],
      nextCursor,
      isDelta: true,
    };
  }

  return {
    items: kept,
    nextCursor,
    isDelta: false,
  };
}

export function createNetworkIntelligenceContributor(
  options: NetworkIntelligenceOptions = {},
): IntelligenceContributorDefinition<typeof NETWORK_INTELLIGENCE_FAMILIES> {
  return defineIntelligenceContributor({
    id: NETWORK_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Network Org Chart',
    version: NETWORK_INTELLIGENCE_VERSION,
    description: 'Read-only projection of visible Org Chart seat responsibilities.',
    families: NETWORK_INTELLIGENCE_FAMILIES,
    supportsDelta: true,
    maxSignalCount: MAX_NETWORK_INTELLIGENCE_SIGNALS,
    async collect(context: IntelligenceCollectContext): Promise<IntelligenceDeltaBatch> {
      context.signal.throwIfAborted();
      const parsedNow = Date.parse(context.now);
      const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
      const nowIso = new Date(nowMs).toISOString();

      const orgChart = await Promise.resolve()
        .then(() => options.readOrgChart?.(context.authority, context.signal))
        .catch(() => undefined);

      context.signal.throwIfAborted();

      const projected = projectOrgChart(orgChart);
      const audience = deriveAudience(context.authority);
      const groups: IntelligenceContribution[][] = [];
      if (projected && canEmitOrgChart(context.authority, projected)) {
        groups.push(await buildOrgChartItems(projected, audience, nowIso, nowMs));
      }

      return buildBoundedBatch(groups, context.cursor);
    },
  });
}

/**
 * Builds the production session-bound NetworkIntelligenceOptions with strict authority,
 * session, workspace, and org-seat verification.
 */
export function createSessionNetworkIntelligenceOptions(
  deps: SessionNetworkIntelligenceDeps,
): NetworkIntelligenceOptions {
  const { agent, host, scope } = deps.parts;

  const matchesSessionAuthority = (authority: IntelligenceAuthorityContext, signal: AbortSignal): boolean => {
    if (signal.aborted) return false;
    const sessionId = host.context.sessionId;
    if (!sessionId || agent.context.sessionId !== sessionId || authority.sessionId !== sessionId) {
      return false;
    }
    return host.context.workspaceId === authority.workspaceId;
  };

  return {
    readOrgChart(authority, signal) {
      if (!matchesSessionAuthority(authority, signal)) return undefined;
      if (!isOrgSeatAuthority(authority)) return undefined;
      const projector = scope.resolve(PO_ORG_CHART_PROJECTION_CONTRACT);
      if (!projector) return undefined;
      const projection = projector.projectForPeerGraph(authority.sessionId);
      if (!projection) return undefined;
      if (projection.selfWorkspaceId !== authority.workspaceId) {
        return undefined;
      }
      return projection;
    },
  };
}

/**
 * Registers the po-network intelligence contributor when the session provides PO_INTELLIGENCE_CONTRACT.
 * Gracefully does nothing when the foundation is absent, and disposes cleanly on scope close/reload.
 */
export function mountNetworkIntelligence(
  parts: Pick<SessionParts, 'scope' | 'signal'>,
  options: NetworkIntelligenceOptions = {},
): () => void {
  if (parts.signal.aborted) return () => {};
  const contributor = createNetworkIntelligenceContributor(options);
  return parts.scope.follow(PO_INTELLIGENCE_CONTRACT, (intelligence) => {
    if (parts.signal.aborted) return () => {};
    const registration = intelligence.register(contributor);
    return () => {
      registration.dispose();
    };
  });
}
