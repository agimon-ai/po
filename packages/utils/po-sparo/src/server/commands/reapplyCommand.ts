import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function reapplyCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('reapply')
    .description('Re-read the profile from HEAD and reapply the cone, keeping expanded folders')
    .argument('[path]', 'Worktree directory', host?.cwd?.() ?? '.')
    .action(async (worktreePath: string) => {
      logger.info(JSON.stringify(await engine.reapply(worktreePath), null, 2));
    });
}
