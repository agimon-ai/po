import { describe, expect, it } from 'vitest';

import { CommandRunner } from '../../src/bin/nodeAdapters.js';
import { runChecked } from '../../src/services/index.js';

describe('CommandRunner', () => {
  const runner = new CommandRunner();
  const node = process.execPath;

  it('captures stdout, stderr and the exit code', async () => {
    const result = await runner.run(
      node,
      ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'],
      { cwd: process.cwd() },
    );
    expect(result).toEqual({ exitCode: 3, stdout: 'out', stderr: 'err' });
  });

  it('runChecked trims stdout and throws CommandFailedError on failure', async () => {
    expect(await runChecked(runner, node, ['-e', 'console.log(" ok ")'], { cwd: process.cwd() })).toBe('ok');
    await expect(runChecked(runner, node, ['-e', 'process.exit(2)'], { cwd: process.cwd() })).rejects.toMatchObject({
      code: 'COMMAND_FAILED',
      exitCode: 2,
    });
  });

  it('rejects when the command cannot be spawned', async () => {
    await expect(runner.run('sparo-no-such-binary', [], { cwd: process.cwd() })).rejects.toThrow();
  });
});
