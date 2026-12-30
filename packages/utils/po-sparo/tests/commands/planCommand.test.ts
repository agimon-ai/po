import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { planCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('planCommand', () => {
  it('prints the resolved plan, defaulting to HEAD', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const result = { profile: 'agiflow', full: false, coneFolders: ['libs', 'products/agiflow'] };
    const plan = vi.spyOn(engine, 'plan').mockResolvedValue(result);

    await planCommand(engine, logger).parseAsync(['agiflow', '--repo', '/repo'], { from: 'user' });

    expect(plan).toHaveBeenCalledWith('/repo', 'agiflow', 'HEAD');
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual(result);
  });
});
