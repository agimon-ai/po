import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { TeamConfig } from '../teamConfig';
import type { TeamAgentSummary } from '../teamConfig/type';

export const TEAM_LATENT_SOURCE = '@agimon-ai/po-team';
const MAX_AGENTS = 50;
const HELP_MODE = PO_HELP_WHEN.state['mode'];

/** Agent definitions as settled artifacts, plus the Help-only teamConfig namespace. Metadata only, no paths. */
export function teamLatentOffers(
  agents: readonly TeamAgentSummary[],
  selection: PoHeadlessSelection,
): readonly PoLatentOffer[] {
  return [
    ...agents.slice(0, MAX_AGENTS).map((agent): PoLatentOffer => ({
      id: `agent:${agent.name}`,
      kind: 'settled-artifact',
      label: agent.name,
      description: `${agent.description} (${agent.source} agent)`,
      source: TEAM_LATENT_SOURCE,
      active: agent.available !== false,
      guide: 'codemode-how-to-team',
    })),
    {
      id: 'namespace:teamConfig',
      kind: 'namespace',
      label: 'teamConfig',
      description: 'Read and change Team agents and settings while Help mode is on.',
      source: TEAM_LATENT_SOURCE,
      active: selection.state?.['mode']?.includes(HELP_MODE) === true,
      requestVia: 'modes.enable',
      activationHint: `modes.enable({ id: '${HELP_MODE}', reason })`,
      guide: 'help-how-to-team',
      when: PO_HELP_WHEN,
      unlocks: ['teamConfig'],
    },
  ];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishTeamLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  config: Pick<TeamConfig, 'agents'>,
  selection: () => PoHeadlessSelection,
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(TEAM_LATENT_SOURCE, async () => teamLatentOffers(await config.agents(), selection())),
  );
}
