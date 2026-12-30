import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function statusCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('status')
    .description('Show the profile, cone and changes of a sparo worktree')
    .argument('[path]', 'Worktree directory', host?.cwd?.() ?? '.')
    .option('--all', 'List every sparo worktree of the repository')
    .action(async (worktreePath: string, options: { all?: boolean }) => {
      const result = options.all ? await engine.list(worktreePath) : await engine.status(worktreePath);
      logger.info(JSON.stringify(result, null, 2));
    });
}
