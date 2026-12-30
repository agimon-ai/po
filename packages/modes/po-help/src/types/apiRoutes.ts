import type { PoHeadlessPromptPreview } from '@agimon-ai/po-core/headless';
import type { PoImprovementProposal } from '@agimon-ai/po-core/help';
import type { ApiResponseOf, ApiRoutes, BrainServicesSnapshot, BrainSlotsSnapshot } from '@agimon-ai/po-core/web';
import type { BrainMcpNodeDetail } from '@agimon-ai/po-session/mcpOutbound';

import type {
  BrainGraph,
  BrainPeersGraph,
  BrainPrompt,
  BrainPromptText,
  BrainSessionGraph,
  BrainSkills,
} from './brainGraph';
export interface BrainSimulationState {
  enabled: boolean;
}
/** The session latent catalog as brain.graph({ kind: 'latent' }) returns it. */
export interface BrainLatentGraph extends BrainGraph {
  kind: 'latent';
}
/** What Brain can read in this session. Counts and flags only, never values or credentials. */
export interface BrainHealth {
  skills: Pick<BrainSkills, 'revision' | 'ready' | 'diagnostics'>;
  latent: { available: boolean; sources: number; offers: number };
  store: { available: boolean };
}
export interface BrainProposals {
  proposals: readonly PoImprovementProposal[];
}

export const routes = {
  simulation: {
    method: 'GET',
    path: '/simulation',
    response: undefined as unknown as ApiResponseOf<BrainSimulationState>,
  },
  setSimulation: {
    method: 'PUT',
    path: '/simulation',
    response: undefined as unknown as ApiResponseOf<BrainSimulationState>,
  },
  services: {
    method: 'GET',
    path: '/services',
    response: undefined as unknown as ApiResponseOf<BrainServicesSnapshot>,
  },
  slots: { method: 'GET', path: '/slots', response: undefined as unknown as ApiResponseOf<BrainSlotsSnapshot> },
  lifecycle: {
    method: 'GET',
    path: '/lifecycle',
    response: undefined as unknown as ApiResponseOf<BrainSessionGraph>,
  },
  prompt: {
    method: 'GET',
    path: '/prompt',
    response: undefined as unknown as ApiResponseOf<BrainSessionGraph>,
  },
  /** Session only, never cached: the code-mode brain.prompt() result, every contribution and its owner. No text. */
  promptSummary: {
    method: 'GET',
    path: '/prompt/summary',
    response: undefined as unknown as ApiResponseOf<BrainPrompt>,
  },
  /** Session only, never cached: one section's or contribution's text for a live revision. A stale revision answers 409. */
  promptText: {
    method: 'GET',
    path: '/prompt/text',
    query: ['revision', 'section', 'contribution'],
    response: undefined as unknown as ApiResponseOf<BrainPromptText>,
  },
  /** Session only: brain.previewPrompt() with a JSON body { revision, changes }. Changes nothing; a stale revision answers 409. */
  previewPrompt: {
    method: 'POST',
    path: '/prompt/preview',
    response: undefined as unknown as ApiResponseOf<PoHeadlessPromptPreview>,
  },
  /** Session only, never cached: the code-mode brain.skills() result with relation evidence. */
  skillsSummary: {
    method: 'GET',
    path: '/skills/summary',
    response: undefined as unknown as ApiResponseOf<BrainSkills>,
  },
  skills: {
    method: 'GET',
    path: '/skills',
    response: undefined as unknown as ApiResponseOf<BrainSessionGraph>,
  },
  peers: {
    method: 'GET',
    path: '/peers',
    response: undefined as unknown as ApiResponseOf<BrainPeersGraph>,
  },
  /** Session only, never cached: canonical-ID sanitized detail for an outbound or inbound MCP node. */
  nodeDetail: {
    method: 'GET',
    path: '/session/node-detail',
    query: ['nodeId', 'revision'],
    response: undefined as unknown as ApiResponseOf<BrainMcpNodeDetail>,
  },
  /** Session only, never cached: the latent catalog, the same graph brain.graph({ kind: 'latent' }) returns. */
  latent: {
    method: 'GET',
    path: '/latent',
    response: undefined as unknown as ApiResponseOf<BrainLatentGraph>,
  },
  /** Session only, never cached: skills diagnostics, latent catalog source count and proposal store availability. */
  health: {
    method: 'GET',
    path: '/health',
    response: undefined as unknown as ApiResponseOf<BrainHealth>,
  },
  /** Session only, never cached: selfImprove.proposals() over HTTP. 503 when this host has no proposal store. */
  proposals: {
    method: 'GET',
    path: '/proposals',
    query: ['limit'],
    response: undefined as unknown as ApiResponseOf<BrainProposals>,
  },
} as const satisfies ApiRoutes;
