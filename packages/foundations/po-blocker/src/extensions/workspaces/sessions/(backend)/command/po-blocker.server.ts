import { defineCommand } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { COMMAND_DESCRIPTION } from '../../../../../constants/poBlocker';
import { DefaultBlockerExtensionService } from '../../../../../services/extensionService';

/**
 * `/po-blocker` on the headless host.
 *
 * The filename is the command name, so nothing repeats it. An Effect rather
 * than a literal because the service is constructed per mount; a command with
 * no per-mount state can supply the object directly instead.
 */
export default defineCommand(
  Effect.sync(() => {
    const service = new DefaultBlockerExtensionService();
    return {
      description: COMMAND_DESCRIPTION,
      async execute(_args, execution) {
        const { message, level } = await service.execute();
        await execution.notify({ body: message, level });
      },
    };
  }),
);
