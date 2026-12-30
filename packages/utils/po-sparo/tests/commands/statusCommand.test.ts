import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { statusCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

const STATUS = { path: '/wt', branch: 'feat', profile: 'demo', full: false, coneFolders: ['libs'], changedFiles: 2 };

describe('statusCommand', () => {
  it('prints one worktree status', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const status = vi.spyOn(engine, 'status').mockResolvedValue(STATUS);

    await statusCommand(engine, logger).parseAsync(['/wt'], { from: 'user' });

    expect(status).toHaveBeenCalledWith('/wt');
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual(STATUS);
  });

  it('lists every worktree with --all', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const list = vi.spyOn(engine, 'list').mockResolvedValue([STATUS]);

    await statusCommand(engine, logger).parseAsync(['/repo', '--all'], { from: 'user' });

    expect(list).toHaveBeenCalledWith('/repo');
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual([STATUS]);
  });
});
