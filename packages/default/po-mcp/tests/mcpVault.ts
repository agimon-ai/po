import { createVaultBroker } from '@agimon-ai/po-vault';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';

export function createMcpVault() {
  const broker = createVaultBroker(createMemoryVault());
  const target = (id: string) =>
    broker.session(
      async () => ({ profile: { id }, generation: 1 }),
      () => {},
    ).mcp;
  return { ...target('default'), forTarget: async (id: string) => target(id) };
}

export const environmentOwner = {
  owner: { kind: 'package' as const, packageName: '@agimon-ai/po-environment', origin: 'po' as const },
  contracts: [],
};
