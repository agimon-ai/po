import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { serveVaultSettings } from '../../../../services/vaultSettings';
import type { VaultSettingsSources } from '../../../../services/vaultSettings/type';
import vaultRoot from '../../root.server';

/**
 * The Vault settings page's routes, behind the Po token. Only the host mount holds the device
 * vault (the root builds `undefined` elsewhere), so any other mount answers 404 rather than reaching
 * for one it does not own. The account vault is read from the root per request, since signing in or
 * out binds and unbinds it while Po runs.
 */
export default defineRoute(
  Effect.map(vaultRoot.tag, (root) => ({
    basePath: 'vault',
    start: () => ({
      fetch: async (request: Request) => {
        const sources: VaultSettingsSources = root
          ? {
              validate: root.validate,
              device: root.device(),
              account: root.account(),
              layers: root.layers,
              layerOptions: root.layerOptions,
            }
          : {};
        return (await serveVaultSettings(sources, request)) ?? new Response(null, { status: 404 });
      },
      // Nothing to release: every request reads the vaults the host holds.
      close: () => undefined,
    }),
  })),
);
