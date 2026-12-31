import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';

import { globalPoConfigPath } from '@agimon-ai/po-config/config';
import { describe, expect, it } from 'vitest';

import { cliHost } from '../../src/bin/hostBootstrap';
import { runInstallPi } from '../../src/cli/commands/install-pi';
import { routeCommand } from '../../src/cli/router';

const sink = (into: string[]) => ({ write: (chunk: string) => void into.push(chunk) });

describe('po install-pi', () => {
  it('saves a local provider once as an absolute path and skips a missing one', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'po-install-pi-'));
    try {
      const work = path.join(home, 'work');
      const provider = path.join(work, 'my-provider');
      await fs.mkdir(provider, { recursive: true });
      const environment = { HOME: home };
      const out: string[] = [];
      const errors: string[] = [];
      expect(routeCommand(['install-pi', 'npm:x'])).toBe('install-pi');

      // A relative path resolves against the caller's directory, not ~/.po/agent.
      await expect(
        runInstallPi(['install-pi', 'my-provider'], environment, work, sink(out), sink(errors)),
      ).resolves.toBe(0);
      await expect(
        runInstallPi(['install-pi', provider, 'missing'], environment, home, sink(out), sink(errors)),
      ).resolves.toBe(1);

      const config = await fs.readFile(globalPoConfigPath(home, environment, cliHost.path), 'utf8');
      expect(config.split(provider)).toHaveLength(2);
      expect(config).not.toContain('missing');
      expect(out.join('')).toContain('already in providers.packages');
      expect(errors.join('')).toContain(path.join(home, 'missing'));
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  });

  it('prints help and fails without a source', async () => {
    const out: string[] = [];
    await expect(runInstallPi(['install-pi'], {}, process.cwd(), sink(out))).resolves.toBe(1);
    expect(stripVTControlCharacters(out.join(''))).toContain('Usage: po install-pi [options] <source...>');
  });
});
