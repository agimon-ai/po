import type { PoBrowseService } from '@agimon-ai/po-browse/contract';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

/**
 * Local Effect key for po-browse's session service. po-browse still exports a pre-Effect
 * `BROWSE_CONTRACT`; swap to its export once po-browse is migrated.
 */
export const BROWSE_CONTRACT = defineServiceContract<PoBrowseService>()('po/browse', {
  scope: 'session',
  description: 'The session browser the hook-browse smoke fixture drives read-only.',
});
