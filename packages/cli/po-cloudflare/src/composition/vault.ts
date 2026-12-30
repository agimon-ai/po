import { createAccountVault, type Vault } from '@agimon-ai/po-vault';

import type { PoNetworkObject } from './poNetworkObject';
import type { PoWorkerEnv } from './poSessionObject';

/** One versioned endpoint for the org's trusted sessions and their fenced writes. */
export function cloudVault(
  env: Pick<PoWorkerEnv, 'PO_NETWORKS'>,
  tenant: { org: string; workspaceId: string } | undefined,
  sessionId: string,
): Vault | undefined {
  if (!tenant) return undefined;
  const { org, workspaceId } = tenant;
  return createAccountVault(
    (operation, input) => {
      // Avoid recursively mapping VaultValue through the stub's RPC types.
      const network = env.PO_NETWORKS.get(env.PO_NETWORKS.idFromName(org)) as unknown as Pick<
        PoNetworkObject,
        'sessionVault'
      >;
      return network.sessionVault(org, workspaceId, sessionId, operation, input);
    },
    undefined,
    () => org,
  );
}
