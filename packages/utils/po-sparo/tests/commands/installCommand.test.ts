import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { installCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('installCommand', () => {
  it('installs the given worktree', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const install = vi.spyOn(engine, 'install').mockResolvedValue();

    await installCommand(engine, logger).parseAsync(['/wt'], { from: 'user' });

    expect(install).toHaveBeenCalledWith('/wt');
    expect(logger.info).toHaveBeenCalledWith('installed');
  });

  it('propagates install failures', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    vi.spyOn(engine, 'install').mockRejectedValue(new Error('pnpm failed'));

    await expect(installCommand(engine, logger).parseAsync(['/wt'], { from: 'user' })).rejects.toThrow('pnpm failed');
    expect(logger.info).not.toHaveBeenCalled();
  });
});
