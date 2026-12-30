import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function installCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('install')
    .description('Run a frozen pnpm install against a lockfile pruned to the cone')
    .argument('[path]', 'Worktree directory', host?.cwd?.() ?? '.')
    .action(async (worktreePath: string) => {
      await engine.install(worktreePath);
      logger.info('installed');
    });
}
