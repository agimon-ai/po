import { defineCommand } from '@agimon-ai/po-core/serverPlugin';

import { COMMAND_DESCRIPTION, COMMAND_NAME } from '../../../../../constants/sandbox';
import type { SandboxServerScope } from './sandboxScope';

/** `/sandbox`, reporting through the caller's notification channel. */
export function createSandboxServerCommand(root: SandboxServerScope) {
  const service = root.service;
  if (!service) return undefined;
  return defineCommand({
    name: COMMAND_NAME,
    description: COMMAND_DESCRIPTION,
    async execute(_args, execution) {
      const result = await service.execute();
      await execution.notify({ body: result.message, level: result.level });
    },
  });
}
