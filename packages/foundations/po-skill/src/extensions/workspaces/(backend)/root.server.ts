import { defineRoot, defineService } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FILE_WATCH_CONTRACT,
  PO_FS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_WORKER_THREADS_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { createSkillInventory, SKILL_INVENTORY_CONTRACT } from '../../../services/skillInventory';

/** Sessions in this workspace share discovery, never registrations or execution state. */
export default defineRoot(Effect.void, {
  id: '@agimon-ai/po-skill/workspace',
  exclusive: false,
  inject: [PO_FS_CONTRACT, PO_FILE_WATCH_CONTRACT],
  optionalHostCapabilities: [PO_WORKER_THREADS_CONTRACT, PO_HOST_RUNTIME_CONTRACT],
  services: [defineService(SKILL_INVENTORY_CONTRACT, createSkillInventory)],
});
