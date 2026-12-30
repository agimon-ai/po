import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { profilesCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('profilesCommand', () => {
  it('prints one profile per line from the requested ref', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const profiles = vi.spyOn(engine, 'profiles').mockResolvedValue(['full', 'agiflow']);

    await profilesCommand(engine, logger).parseAsync(['--repo', '/repo', '--ref', 'main'], { from: 'user' });

    expect(profiles).toHaveBeenCalledWith('/repo', 'main');
    expect(logger.info.mock.calls.map(([line]) => line)).toEqual(['full', 'agiflow']);
  });
});
