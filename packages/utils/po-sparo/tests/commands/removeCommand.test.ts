import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { removeCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('removeCommand', () => {
  it.each([
    [['/wt'], false],
    [['/wt', '--force'], true],
  ])('remove %j passes force=%s', async (args, force) => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const remove = vi.spyOn(engine, 'remove').mockResolvedValue();

    await removeCommand(engine, logger).parseAsync(args, { from: 'user' });

    expect(remove).toHaveBeenCalledWith('/wt', force);
    expect(logger.info).toHaveBeenCalledWith('removed /wt');
  });
});
