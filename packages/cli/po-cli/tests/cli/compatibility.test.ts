import { expect, it, vi } from 'vitest';

import { runCli } from '../../src/cli/cliApp';
import { runStart } from '../../src/cli/commands/start';
import { parseHarnessArgs } from '../../src/exports/options';

vi.mock('../../src/cli/commands/start', () => ({ runStart: vi.fn(async () => 17) }));

it('isolates both harness passes and keeps raw web arguments intact', async () => {
  const args = ['--profile', 'sync', '--port', '8000'];
  const first = parseHarnessArgs(args, {}, '/repo');
  expect(first.options.profile).toBe('sync');
  parseHarnessArgs(['--explain'], {}, '/other');
  expect(parseHarnessArgs(args, {}, '/repo')).toEqual(first);
  expect(await runCli(args)).toBe(17);
  expect(runStart).toHaveBeenCalledWith(['--profile', 'sync', '--port', '8000']);
});

it('does not launch web for retired compat', async () => {
  await expect(runCli(['compat'])).rejects.toThrow(/retired/);
});

it('keeps harmless sync diagnostics exact and hides credentials', async () => {
  await expect(runCli(['sync', '--force', '--preset', 'x'])).rejects.toThrow(
    /^Unknown po sync option\(s\): --force --preset x$/,
  );
  for (const args of [['--token=CANARY'], ['--headless-token', 'CANARY']]) {
    await expect(runCli(['sync', ...args])).rejects.toThrow(/^Unknown po sync option\(s\): (?!.*CANARY).+$/);
  }
});
