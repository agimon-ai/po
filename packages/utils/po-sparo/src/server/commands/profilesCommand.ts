import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function profilesCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('profiles')
    .description('List available profiles at a ref')
    .option('--repo <path>', 'Repository checkout', host?.cwd?.() ?? '.')
    .option('--ref <ref>', 'Commit to read profiles from', 'HEAD')
    .action(async (options: { repo: string; ref: string }) => {
      for (const profile of await engine.profiles(options.repo, options.ref)) logger.info(profile);
    });
}
