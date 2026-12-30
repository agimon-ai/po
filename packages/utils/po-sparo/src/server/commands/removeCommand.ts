import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';

export function removeCommand(engine: SparoEngine, logger: Logger): Command {
  return new Command('remove')
    .description('Remove a sparo worktree (the branch is kept)')
    .argument('<path>', 'Worktree directory')
    .option('-f, --force', 'Remove even with uncommitted changes')
    .action(async (worktreePath: string, options: { force?: boolean }) => {
      await engine.remove(worktreePath, options.force === true);
      logger.info(`removed ${worktreePath}`);
    });
}
