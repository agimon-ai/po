import { PO_LATENT_CATALOG_CONTRACT, type PoLatentOffer } from '@agimon-ai/po-core/latentCatalog';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';

import type { ExtensionOffer } from '../extensionNamespace';

export const PRESET_LATENT_SOURCE = '@agimon-ai/po-preset';
const MAX_LAYERS = 50;
const LAYER_REASON = 'Agents do not request workspace layers from the catalog. Ask the person to turn it on.';

/** Workspace layers and the modes namespace as latent offers. Layers are never approvable from the catalog. */
export function presetLatentOffers(
  layers: readonly ExtensionOffer[],
  modesNamespaceActive: boolean,
): readonly PoLatentOffer[] {
  return [
    ...layers.slice(0, MAX_LAYERS).map((layer): PoLatentOffer => ({
      id: `extension-layer:${layer.layer}`,
      kind: 'extension-layer',
      label: layer.layer,
      description: `Workspace layer with ${layer.packages.length} packages.`,
      source: PRESET_LATENT_SOURCE,
      active: layer.active,
      approvable: false,
      unavailableReason: layer.unavailableReason ?? LAYER_REASON,
    })),
    {
      id: 'namespace:modes',
      kind: 'namespace',
      label: 'modes',
      description: 'Code-mode namespace that asks the person to turn on an agent-requestable mode.',
      source: PRESET_LATENT_SOURCE,
      active: modesNamespaceActive,
      unlocks: ['modes.enable'],
    },
  ];
}

/** Softly follows the session latent catalog; does nothing when no catalog is provided. */
export function publishPresetLatentOffers(
  scope: Pick<PoServerScopeService, 'follow'>,
  read: () => { readonly layers: readonly ExtensionOffer[]; readonly modesNamespaceActive: boolean },
): () => void {
  return scope.follow(PO_LATENT_CATALOG_CONTRACT, (catalog) =>
    catalog.register(PRESET_LATENT_SOURCE, () => {
      const { layers, modesNamespaceActive } = read();
      return presetLatentOffers(layers, modesNamespaceActive);
    }),
  );
}
