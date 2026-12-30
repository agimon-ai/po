import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { initCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('initCommand', () => {
  it('reports the backup when config changed', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const init = vi.spyOn(engine, 'init').mockResolvedValue({ changed: true, backup: '/repo/.git/sparo/config.bak' });

    await initCommand(engine, logger).parseAsync(['--repo', '/repo'], { from: 'user' });

    expect(init).toHaveBeenCalledWith('/repo');
    expect(logger.info).toHaveBeenCalledWith('enabled extensions.worktreeConfig (backup: /repo/.git/sparo/config.bak)');
  });

  it('reports when already enabled', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    vi.spyOn(engine, 'init').mockResolvedValue({ changed: false });

    await initCommand(engine, logger).parseAsync(['--repo', '/repo'], { from: 'user' });

    expect(logger.info).toHaveBeenCalledWith('already enabled');
  });
});
