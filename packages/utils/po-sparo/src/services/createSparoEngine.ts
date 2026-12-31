import { Schema } from 'effect';

import { SparsePolicy, type SparsePolicyType } from '../schemas/SparsePolicy.js';
import type { ICommandRunner } from '../types/index.js';
import type { Logger } from '../types/logging/logger.js';
import { ScopedFileSystem, type SparoFileSystem } from './fileSystem.js';
import { GitClient } from './GitClient.js';
import { LockfilePruner } from './LockfilePruner.js';
import { ProfileService } from './ProfileService.js';
import { SparoEngine } from './SparoEngine.js';
import { WorktreeStateStore } from './WorktreeStateStore.js';

export interface SparoCapabilities {
  fs: SparoFileSystem;
  exec: ICommandRunner;
  logger: Logger;
}

/** Bind a single operation or CLI invocation. Never shares environment or cancellation across sessions. */
export function createSparoEngine(
  input: SparoCapabilities & { policy: SparsePolicyType; signal: AbortSignal },
): SparoEngine {
  input.signal.throwIfAborted();
  const policy = Schema.decodeUnknownSync(SparsePolicy, { onExcessProperty: 'error' })(input.policy);
  const runner: ICommandRunner = {
    run: (command, args, options) => {
      input.signal.throwIfAborted();
      return input.exec.run(command, args, { ...options, signal: input.signal });
    },
  };
  const fs = new ScopedFileSystem(input.fs, input.signal);
  const git = new GitClient(runner);
  return new SparoEngine({
    fs,
    policy,
    runner,
    git,
    cleanupGit: new GitClient({
      run: (command, args, options) =>
        input.exec.run(command, args, { ...options, signal: new AbortController().signal }),
    }),
    profiles: new ProfileService(git, policy),
    pruner: new LockfilePruner(),
    state: new WorktreeStateStore(fs, input.signal),
    logger: input.logger,
  });
}
