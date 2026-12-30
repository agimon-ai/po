import { defineRoot, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, PO_VAULT_ENVIRONMENTS_CONTRACT } from '@agimon-ai/po-vault';
import { Effect } from 'effect';

import { createEnvironmentSettingsApi } from '../../services/environmentSettingsApi';
import type { EnvironmentStore } from '../../services/environmentStore';
import { PO_ENVIRONMENT_CATALOG_CONTRACT } from '../../types/environmentContract';
import { SOURCE, offerEnvironmentHost } from './_lib/hostOffer';

export default defineRoot(
  Effect.gen(function* () {
    const invocation = yield* PoInvocation;
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    yield* offerEnvironmentHost;
    const store = () =>
      (
        scope.resolve(PO_ENVIRONMENT_CATALOG_CONTRACT) as { ownerStore?: () => EnvironmentStore } | undefined
      )?.ownerStore?.();
    const state: { store: () => EnvironmentStore | undefined; api: ReturnType<typeof createEnvironmentSettingsApi> } = {
      store,
      api: createEnvironmentSettingsApi(() => (host.scope === 'host' ? store() : undefined), invocation),
    };
    return state;
  }),
  {
    id: `${SOURCE}/host`,
    // One live generation only: a reload stops the old one first instead of running two side by side.
    exclusive: true,
    publishes: [PO_ENVIRONMENT_CATALOG_CONTRACT, PO_ENVIRONMENT_MCP_ADMIN_CONTRACT, PO_VAULT_ENVIRONMENTS_CONTRACT],
  },
);
