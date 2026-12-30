import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import manifest from '../../package.json' with { type: 'json' };
it.each(['-h', '--help', '--version', '-V', '-v'])('handles %s before supervisor startup', (flag) => {
  const home = mkdtempSync(join(tmpdir(), 'serve-info-'));
  try {
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL('../../dist/bin/serve.mjs', import.meta.url)), flag],
      {
        encoding: 'utf8',
        timeout: 10000,
        env: { ...process.env, PO_HOME: home, PO_SERVER_SUPERVISED: undefined, FORCE_COLOR: undefined },
      },
    );
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    if (flag === '-h' || flag === '--help') expect(result.stdout).toContain('Usage: po-server');
    else expect(result.stdout).toBe(manifest.version + String.fromCharCode(10));
    expect(readdirSync(home)).toEqual([]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
