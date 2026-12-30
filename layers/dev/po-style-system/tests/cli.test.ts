import manifest from '@agimon-ai/po-style-system/package.json' with { type: 'json' };
import { it, expect, vi } from 'vitest';

import { runDesignCli } from '../src/services/designCli';
import type { DesignCliHost } from '../src/services/designCli/type';

it('selects the workspace and preserves discovery argv and exit code', async () => {
  const delegateDiscovery = vi.fn().mockResolvedValue(7);
  const host = {
    resolvePath: (p: string) => p,
    realpath: async (p: string) => '/root/' + p,
    delegateDiscovery,
  } as unknown as DesignCliHost;
  expect(await runDesignCli(['list-themes', '--json', '--workspace-root=app', '--foo', 'bar'], host)).toBe(7);
  expect(delegateDiscovery).toHaveBeenCalledWith(['list-themes', '--json', '--foo', 'bar'], '/root/app');
});

it.each(['--version', '-V', '-v', '-h', '--help'])('prints package information for %s', async (flag) => {
  let stdout = '';
  const host = {
    writeStdout: (chunk: string) => {
      stdout += chunk;
    },
  } as unknown as DesignCliHost;
  expect(await runDesignCli([flag], host)).toBe(0);
  if (flag.includes('h')) {
    for (const text of ['Usage: po-design', 'Examples:', 'Environment:', 'Exit codes:', 'po-style-system'])
      expect(stdout).toContain(text);
  } else expect(stdout).toBe(manifest.version + '\n');
});
