import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { reapplyCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('reapplyCommand', () => {
  it('reapplies the profile of the given worktree', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const status = { path: '/wt', profile: 'demo', full: false, coneFolders: ['libs'], changedFiles: 0 };
    const reapply = vi.spyOn(engine, 'reapply').mockResolvedValue(status);

    await reapplyCommand(engine, logger).parseAsync(['/wt'], { from: 'user' });

    expect(reapply).toHaveBeenCalledWith('/wt');
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual(status);
  });
});
