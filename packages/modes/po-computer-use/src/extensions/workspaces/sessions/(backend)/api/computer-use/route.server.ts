import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { defineContribution } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

// Optional: mounted only when the session has a Desktop computer-use binding.
export default defineContribution(
  Effect.map(root.tag, (server): PoApi | undefined => server.api?.find((api) => api.basePath === 'computer-use')),
);
