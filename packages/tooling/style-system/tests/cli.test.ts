import { spawnSync } from 'node:child_process';
import { it, expect } from 'vitest';
import manifest from '../package.json' with { type: 'json' };

it.each(['--version', '-V', '-v', '-h', '--help'])('prints package information for %s', (flag) => {
  const result = spawnSync(process.execPath, [manifest.bin['po-style-system-tooling'], flag], { encoding: 'utf8' });
  expect(result).toMatchObject({ status: 0, stderr: '' });
  if (flag.includes('h')) {
    for (const text of ['Usage: po-style-system-tooling', 'Examples:', 'Environment:', 'Exit codes:'])
      expect(result.stdout).toContain(text);
  } else expect(result.stdout).toBe(manifest.version + '\n');
});
