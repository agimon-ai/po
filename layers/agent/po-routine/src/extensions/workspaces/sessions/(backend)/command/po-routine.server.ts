import { defineCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { COMMAND_DESCRIPTION } from '../../../../../constants/poRoutine';
import root from '../root.server';
export default defineCommand(
  Effect.map(root.tag, (routine) => ({
    description: COMMAND_DESCRIPTION,
    async execute(_args, execution) {
      await execution.notify({ body: (await routine.checkIn()) || 'No routines applied.', level: 'info' });
    },
  })),
);
