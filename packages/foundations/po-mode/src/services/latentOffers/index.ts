import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScope } from '@agimon-ai/po-core/serverPlugin';

import type { ModeRecord } from '../../schemas/mode';

export const MODE_LATENT_SOURCE = '@agimon-ai/po-mode';

/** One latent offer per registered mode: metadata only, active when the mode is on. */
export function modeLatentOffers(records: readonly ModeRecord[]): readonly PoLatentOffer[] {
  return records.map(({ descriptor, state }) => {
    const approvable = descriptor.agentRequestable === true;
    return {
      id: `mode:${descriptor.id}`,
      kind: 'mode',
      label: descriptor.label,
      description: descriptor.description,
      source: MODE_LATENT_SOURCE,
      active: state.activation === 'active',
      approvable,
      ...(approvable ? { requestVia: 'modes.enable' } : {}),
      ...(descriptor.activationSummary ? { activationHint: descriptor.activationSummary } : {}),
    };
  });
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishModeLatentOffers(
  scope: Pick<PoServerScope, 'follow'>,
  read: () => readonly ModeRecord[],
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(MODE_LATENT_SOURCE, () => modeLatentOffers(read())),
  );
}
