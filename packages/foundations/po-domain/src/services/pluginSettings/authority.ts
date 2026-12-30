import { PO_HOST_CONFIG_CONTRACT, type HostConfigService } from '@agimon-ai/po-config';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';

export async function hostMarketplaceOrigin(config: HostConfigService): Promise<string> {
  return marketplaceOrigin((await config.read()).settings.marketplace?.url);
}

/** Resolve again before committing a pin, including after a host service replacement. */
export function marketplaceAuthority(scope: Pick<PoServerScopeService, 'resolve'>) {
  return async () => {
    const config = scope.resolve(PO_HOST_CONFIG_CONTRACT);
    if (!config) throw new Error('Host marketplace authority is unavailable.');
    return hostMarketplaceOrigin(config);
  };
}
