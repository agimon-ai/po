import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

const run = promisify(execFile);
const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ENTRY = path.join(PACKAGE_ROOT, 'dist/bin/serve.mjs');
const childEnvironment = { ...process.env };
delete childEnvironment.FORCE_COLOR;
delete childEnvironment.NO_COLOR;

/**
 * Spawned rather than imported: the point of the lazy imports in serve.ts is
 * that `--help` and `--version` answer before the cockpit's dependencies load,
 * and a test that imported the entry would have paid that cost already. The
 * hub's WebAuthn stack prints two experimental-feature warnings when it loads,
 * so a clean stderr is the observable proof it did not.
 */
describe('po-web informational flags', () => {
  it.each(['--help', '-h'])('prints %s on stdout and nothing on stderr', async (flag) => {
    const { stdout, stderr } = await run(process.execPath, [ENTRY, flag], {
      cwd: PACKAGE_ROOT,
      env: childEnvironment,
    });
    expect(stdout).toContain('Usage: po-web [options]');
    for (const section of ['Examples:', 'Environment:', 'Exit codes:']) expect(stdout).toContain(section);
    expect(stderr).toBe('');
  });

  it.each(['--version', '-v', '-V'])('prints %s on stdout and nothing on stderr', async (flag) => {
    const { stdout, stderr } = await run(process.execPath, [ENTRY, flag], {
      cwd: PACKAGE_ROOT,
      env: childEnvironment,
    });
    expect(stdout.trim()).toMatch(/^\d+\.\d+\.\d+/);
    expect(stderr).toBe('');
  });
});
it('does not echo credentials on parse failure', async () => {
  await expect(
    run(process.execPath, [ENTRY, '--headless-token=private-value', '--unknown'], {
      cwd: PACKAGE_ROOT,
      env: childEnvironment,
    }),
  ).rejects.toMatchObject({ code: 1, stdout: '', stderr: expect.not.stringContaining('private-value') });
});
