import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { PoScaffoldRegistry } from '@agimon-ai/po-scaffold';

/**
 * po-scaffold's host registry (`po/scaffold`), keyed locally by the slice this package writes into.
 * Swap to po-scaffold's `SCAFFOLD_REGISTRY_CONTRACT` once its build exports it.
 */
export const VIDEO_SCAFFOLD_REGISTRY_CONTRACT = defineServiceContract<Pick<PoScaffoldRegistry, 'register'>>()(
  'po/scaffold',
  {
    scope: 'host',
    description: 'Register template sets that the scaffold namespace and the Templates settings pages offer.',
  },
);
