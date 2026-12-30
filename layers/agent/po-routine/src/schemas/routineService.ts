import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { RoutineInspectionService } from '../services/routine/type';

export const PO_ROUTINE_CONTRACT = defineServiceContract<RoutineInspectionService>()('po/routine', {
  scope: 'session',
  description: 'Inspect applied profile routines without reconciling or mutating tasks.',
});
