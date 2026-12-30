import type { IntelligenceAuthorityContext, IntelligenceContributionKind } from '@agimon-ai/po-core/intelligence';

import type { PoOrgChartPeerProjection } from '../orgChartProjection/type';
import type { SessionParts } from '../sessionSurface';

export const NETWORK_INTELLIGENCE_SOURCE = '@agimon-ai/po-network';
export const NETWORK_INTELLIGENCE_CONTRIBUTOR_ID = 'po-network';
export const NETWORK_INTELLIGENCE_VERSION = '1.0.0';
export const MAX_NETWORK_INTELLIGENCE_ITEMS = 64;
export const MAX_NETWORK_INTELLIGENCE_PAYLOAD_BYTES = 8 * 1024;
export const MAX_NETWORK_INTELLIGENCE_SIGNALS = 8;
export const MAX_NETWORK_INTELLIGENCE_RENDERED_CHARS = 1_200;
export const NETWORK_INTELLIGENCE_FAMILIES = [
  'signal',
  'guidance',
] as const satisfies readonly IntelligenceContributionKind[];

export interface NetworkIntelligenceOptions {
  /** Returns caller-filtered Org Chart projection (backed by Phase 0B visibility parity). */
  readOrgChart?: (
    authority: IntelligenceAuthorityContext,
    signal: AbortSignal,
  ) => Promise<PoOrgChartPeerProjection | undefined> | PoOrgChartPeerProjection | undefined;
}

export interface SessionNetworkIntelligenceDeps {
  readonly parts: Pick<SessionParts, 'agent' | 'host' | 'scope'>;
}
