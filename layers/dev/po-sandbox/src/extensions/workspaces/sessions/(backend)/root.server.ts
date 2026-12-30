import { defineRoot } from '@agimon-ai/po-core/pluginAbi';
import type { PoServerProviderOverrides } from '@agimon-ai/po-core/serverPlugin';

import { brokeredProviderOverrides } from '../../../../services/brokerProviders';
import { createSandboxServerRoot } from './_lib/serverRoot';

export default defineRoot(createSandboxServerRoot, {
  id: '@agimon-ai/po-sandbox/session',
  exclusive: true,
  providerOverrides: (({ environment }) =>
    brokeredProviderOverrides(environment).map(({ provider, baseUrl }) => ({
      name: provider,
      baseUrl,
    }))) satisfies PoServerProviderOverrides,
});
