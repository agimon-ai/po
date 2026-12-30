import type { PoExtensionContext } from '@agimon-ai/po-core/pluginAbi';

import type { ModeCatalogService, ModeOwnerDefinition, ModeOwnerHandle } from '../../schemas/mode';

/** Register an owner directly with the injected session catalog. */
export function registerModeOwner<ExtensionContext extends PoExtensionContext>(
  catalog: ModeCatalogService,
  definition: ModeOwnerDefinition<ExtensionContext>,
): ModeOwnerHandle {
  return catalog.registerOwner(definition);
}
