import { describe, expect, it, vi } from 'vitest';

import { nodeFileSystem, CommandRunner } from '../../src/bin/nodeAdapters.js';
import { doctorCommand } from '../../src/server/commands/index.js';
import { createSparoEngine } from '../../src/services/index.js';
import { POLICY } from '../policy.js';

describe('doctorCommand', () => {
  it('prints each check and fails when any check fails', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    vi.spyOn(engine, 'doctor').mockResolvedValue([
      { name: 'extensions.worktreeConfig', ok: true, detail: 'enabled' },
      { name: '/wt', ok: false, detail: 'missing state' },
    ]);

    const setExitCode = vi.fn();
    await doctorCommand(engine, logger, { setExitCode }).parseAsync(['--repo', '/repo'], { from: 'user' });

    expect(logger.info.mock.calls.map(([line]) => line)).toEqual([
      'ok   extensions.worktreeConfig: enabled',
      'FAIL /wt: missing state',
    ]);
    expect(setExitCode).toHaveBeenCalledWith(1);
  });

  it('leaves the exit code alone when every check passes', async () => {
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const engine = createSparoEngine({
      fs: nodeFileSystem,
      exec: new CommandRunner(),
      logger,
      policy: POLICY,
      signal: new AbortController().signal,
    });
    const doctor = vi.spyOn(engine, 'doctor').mockResolvedValue([{ name: 'x', ok: true, detail: 'fine' }]);

    const setExitCode = vi.fn();
    await doctorCommand(engine, logger, { setExitCode }).parseAsync(['--repo', '/repo'], { from: 'user' });

    expect(doctor).toHaveBeenCalledWith('/repo');
    expect(setExitCode).not.toHaveBeenCalled();
  });
});
