import { Command } from 'commander';

import type { SparoEngine } from '../../services/index.js';
import type { Logger } from '../../types/logging/index.js';
import type { CommandHost } from './index.js';

interface CreateOptions {
  repo: string;
  profile: string;
  base: string;
  install: boolean;
}

export function createCommand(engine: SparoEngine, logger: Logger, host?: CommandHost): Command {
  return new Command('create')
    .description('Create a sparse linked worktree for a sparse profile')
    .argument('<path>', 'Directory for the new worktree')
    .argument('<branch>', 'Branch to check out; created from --base when it does not exist')
    .requiredOption('-p, --profile <profile>', 'Sparse profile name, or full')
    .option('--repo <path>', 'Repository checkout', host?.cwd?.() ?? '.')
    .option('--base <ref>', 'Start point for a new branch', 'HEAD')
    .option('--no-install', 'Skip the scoped pnpm install')
    .action(async (worktreePath: string, branch: string, options: CreateOptions) => {
      const status = await engine.create({
        repoRoot: options.repo,
        path: worktreePath,
        branch,
        base: options.base,
        profile: options.profile,
        install: options.install,
      });
      logger.info(JSON.stringify(status, null, 2));
    });
}
