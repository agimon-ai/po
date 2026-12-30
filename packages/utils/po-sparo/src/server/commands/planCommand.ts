import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function planCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('plan')
    .description('Print the cone folders a profile resolves to')
    .argument('<profile>', 'Sparse profile name, or full')
    .option('--repo <path>', 'Repository checkout', host?.cwd?.() ?? '.')
    .option('--ref <ref>', 'Commit to read the profile from', 'HEAD')
    .action(async (profile: string, options: { repo: string; ref: string }) => {
      logger.info(JSON.stringify(await engine.plan(options.repo, profile, options.ref), null, 2));
    });
}
