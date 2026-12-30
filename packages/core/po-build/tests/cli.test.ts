import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import manifest from '@agimon-ai/po-build/package.json' with { type: 'json' };
import { it, expect } from 'vitest';

import { setupModel } from './modelFixture';

it('emits only model JSON in generate and check modes', { timeout: 60000 }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-build-cli-'));
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', type: 'module' }));
    setupModel(dir);
    const run = (...args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, ['dist/bin/cli.mjs', '--models', dir, ...args], { encoding: 'utf8' }),
      ) as unknown;
    const generated = run();
    expect(generated).toEqual({
      contributions: [expect.objectContaining({ ownerPackage: 'fixture' })],
      manifest: expect.objectContaining({ version: 2 }),
    });
    expect(run('--check')).toEqual(generated);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['--version', '-V', '-v', '-h', '--help'])('prints package information for %s', (flag) => {
  const result = spawnSync(process.execPath, [manifest.bin['po-build'], flag], { encoding: 'utf8' });
  expect(result).toMatchObject({ status: 0, stderr: '' });
  if (flag.includes('h')) {
    for (const text of ['Usage: po-build', 'Examples:', 'Environment:', 'Exit codes:'])
      expect(result.stdout).toContain(text);
  } else expect(result.stdout).toBe(manifest.version + '\n');
});
