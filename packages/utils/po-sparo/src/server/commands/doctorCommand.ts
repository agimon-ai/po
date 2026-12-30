import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

export function doctorCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('doctor')
    .description('Check repository settings and sparo worktree state')
    .option('--repo <path>', 'Repository checkout', host?.cwd?.() ?? '.')
    .action(async (options: { repo: string }) => {
      const checks = await engine.doctor(options.repo);
      for (const check of checks) logger.info(`${check.ok ? 'ok  ' : 'FAIL'} ${check.name}: ${check.detail}`);
      if (checks.some((check) => !check.ok)) host?.setExitCode?.(1);
    });
}
