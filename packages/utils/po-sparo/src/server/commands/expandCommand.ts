import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function expandCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('expand')
    .description('Add folders to the cone of a sparo worktree')
    .argument('<folders...>', 'Repository-relative folders')
    .option('--path <path>', 'Worktree directory', host?.cwd?.() ?? '.')
    .action(async (folders: string[], options: { path: string }) => {
      logger.info(JSON.stringify(await engine.expand(options.path, folders), null, 2));
    });
}
