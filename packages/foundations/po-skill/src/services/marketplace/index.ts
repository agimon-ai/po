import type { HostConfigService } from '@agimon-ai/po-config';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';

/** Null keeps local discovery available without authorizing a marketplace or loading host files. */
export async function hostMarketplaceOrigin(host?: HostConfigService): Promise<string | null> {
  return host ? marketplaceOrigin((await host.read()).settings.marketplace?.url) : null;
}
