import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { IntelligenceConcurrencyLimiter } from './types';

export const PO_INTELLIGENCE_HOST_LIMITER_SERVICE = 'po/intelligence-host-limiter';

/**
 * Host-scoped DI contract sharing the bounded intelligence collection concurrency
 * budget across all sessions on a host without module-level globals.
 */
export const PO_INTELLIGENCE_HOST_LIMITER_CONTRACT = defineServiceContract<IntelligenceConcurrencyLimiter>()(
  PO_INTELLIGENCE_HOST_LIMITER_SERVICE,
  {
    scope: 'host',
    description: 'Share the host-scoped intelligence collection concurrency budget across sessions.',
  },
);
