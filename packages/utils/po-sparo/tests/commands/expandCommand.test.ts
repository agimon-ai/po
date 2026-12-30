import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { expandCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('expandCommand', () => {
  it('passes every folder to engine.expand', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const status = { path: '/wt', profile: 'demo', full: false, coneFolders: ['a', 'b'], changedFiles: 0 };
    const expand = vi.spyOn(engine, 'expand').mockResolvedValue(status);

    await expandCommand(engine, logger).parseAsync(['a', 'b', '--path', '/wt'], { from: 'user' });

    expect(expand).toHaveBeenCalledWith('/wt', ['a', 'b']);
    expect(JSON.parse(logger.info.mock.calls[0]?.[0])).toEqual(status);
  });
});
