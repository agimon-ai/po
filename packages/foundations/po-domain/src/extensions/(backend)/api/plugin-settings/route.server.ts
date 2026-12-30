import { defineRoute } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect, Path } from 'effect';

import { marketplaceAuthority } from '../../../../services/pluginSettings/authority';
import { createPluginSettingsApi } from '../../../../services/pluginSettingsApi';

/** Mounts Settings > Plugins at `plugin-settings`, globally; the folder states the scope and base path. */
export default defineRoute(
  Effect.gen(function* () {
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    return createPluginSettingsApi(() => scope.resolve(PO_FS_CONTRACT), marketplaceAuthority(scope), yield* Path.Path);
  }),
);
