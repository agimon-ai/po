import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

/** sparo init: enable extensions.worktreeConfig once, backing up the shared git config first. */
export function initCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('init')
    .description(
      'Enable per-worktree git config (extensions.worktreeConfig) so sparse rules never leak into the main checkout',
    )
    .option('--repo <path>', 'Repository checkout', host?.cwd?.() ?? '.')
    .action(async (options: { repo: string }) => {
      const result = await engine.init(options.repo);
      logger.info(result.changed ? `enabled extensions.worktreeConfig (backup: ${result.backup})` : 'already enabled');
    });
}
