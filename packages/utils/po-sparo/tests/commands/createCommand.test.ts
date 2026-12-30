import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { createCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

const STATUS = { path: '/wt', branch: 'feat', profile: 'demo', full: false, coneFolders: ['libs'], changedFiles: 0 };

describe('createCommand', () => {
  it('maps arguments and options to engine.create and prints the status', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const create = vi.spyOn(engine, 'create').mockResolvedValue(STATUS);

    await createCommand(engine, logger).parseAsync(
      ['/wt', 'feat', '-p', 'demo', '--repo', '/repo', '--base', 'main', '--no-install'],
      {
        from: 'user',
      },
    );

    expect(create).toHaveBeenCalledWith({
      repoRoot: '/repo',
      path: '/wt',
      branch: 'feat',
      base: 'main',
      profile: 'demo',
      install: false,
    });
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual(STATUS);
  });

  it('installs by default from HEAD', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const create = vi.spyOn(engine, 'create').mockResolvedValue(STATUS);

    await createCommand(engine, logger).parseAsync(['/wt', 'feat', '--profile', 'full'], { from: 'user' });

    expect(create).toHaveBeenCalledWith(expect.objectContaining({ base: 'HEAD', profile: 'full', install: true }));
  });
});
