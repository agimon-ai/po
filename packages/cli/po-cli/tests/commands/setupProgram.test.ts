import { expect, it } from 'vitest';

import { runApiExport } from '../../src/cli/commands/api-export';
import { runInit } from '../../src/cli/commands/init';
import { parseSyncArgs } from '../../src/cli/commands/sync';

it('retains sync switches and deduplicates deferred builds in request order', () => {
  expect(
    parseSyncArgs([
      'sync',
      '--global',
      '--json',
      '--check',
      '--prepare-server',
      '--defer-mcp-app',
      '--defer-native',
      '--defer-mcp-app',
      '--skip-artifact-builds',
      '--doctor',
    ]),
  ).toEqual({
    check: true,
    doctor: true,
    globalOnly: true,
    json: true,
    prepareServer: true,
    skipArtifactBuilds: true,
    deferArtifacts: ['mcp-app', 'native'],
  });
  expect(() => parseSyncArgs(['sync', '--other'])).toThrow('--other');
});
it('rejects unsupported init flags before writing', async () => {
  await expect(runInit(['init', '--other'])).rejects.toThrow('--other');
});
it.each(['--out', '--preset'])('rejects duplicate and missing %s values before exporting', async (flag) => {
  await expect(runApiExport(['api-export', flag, 'one', flag, 'two'])).rejects.toThrow('more than once');
  await expect(runApiExport(['api-export', flag, '--strict'])).rejects.toThrow('requires a value');
});
