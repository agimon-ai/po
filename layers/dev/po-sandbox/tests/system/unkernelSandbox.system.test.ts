import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { afterAll, describe, expect, it } from 'vitest';

import { seatbeltProfile } from '../../src/services/systemProfile';
import { unkernelCacheDirectory, unkernelDiskDirectory } from '../../src/services/unkernelSandbox';
import { path } from '../hostPath';

/**
 * The built unkernel runner loads the optional peer and passes its own support check, both bare and under the
 * Seatbelt profile the provider wraps it in. A full guest boot downloads a distro and installs Po (minutes, network),
 * so it stays a manual check. Opt in with PO_SANDBOX_REAL_UNKERNEL=1 after `nx build @agimon-ai/po-sandbox`.
 */

const PACKAGE_ROOT = path.resolve(import.meta.dirname, '../..');
const ENTRY = path.join(PACKAGE_ROOT, 'dist', 'bin', 'unkernelRunner.mjs');
const ready = process.env.PO_SANDBOX_REAL_UNKERNEL === '1' && fs.existsSync(ENTRY);
const node = fs.realpathSync(process.execPath);

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-unk-sys-')));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe.runIf(ready)('unkernel runner (real peer)', () => {
  it('passes its support check bare', () => {
    const result = spawnSync(node, [ENTRY, '--check'], { encoding: 'utf8' });
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('unkernel ready');
    expect(result.status).toBe(0);
  });

  it.runIf(process.platform === 'darwin')('passes its support check under the Seatbelt profile', () => {
    const home = path.join(tmp, 'home');
    const poHome = path.join(home, '.po');
    const sandboxDir = path.join(poHome, 'sandboxes', 'w1');
    const shelf = path.join(poHome, 'agent', 'po-host-artifacts');
    const tokenFile = path.join(poHome, 'sandbox-tokens', 'w1');
    const root = path.join(tmp, 'ws');
    const extraWritable = [unkernelCacheDirectory(path, poHome), unkernelDiskDirectory(path, poHome)];
    for (const dir of [root, sandboxDir, shelf, path.dirname(tokenFile), ...extraWritable])
      fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tokenFile, 'secret');
    // A checkout links the peer from the workspace store; a real install keeps it under the install root.
    const installRoot = path.dirname(
      path.dirname(fs.realpathSync(path.join(PACKAGE_ROOT, 'node_modules', 'unkernel'))),
    );
    const workspaceRoot = installRoot.slice(0, installRoot.indexOf(`${path.sep}node_modules${path.sep}`));
    const profile = seatbeltProfile(path, {
      root,
      sandboxDir,
      shelf,
      tokenFile,
      nodePath: node,
      installRoot: workspaceRoot,
      hubPort: 7777,
      homeDirectory: home,
      poHome,
      agentDir: path.join(poHome, 'agent'),
      seedFiles: [],
      extraWritable,
    });
    const result = spawnSync('/usr/bin/sandbox-exec', ['-p', profile, node, ENTRY, '--check'], {
      encoding: 'utf8',
      env: { ...process.env, UNKERNEL_CACHE_DIR: extraWritable[0] },
    });
    expect({ status: result.status, signal: result.signal, stderr: result.stderr }).toEqual({
      status: 0,
      signal: null,
      stderr: '',
    });
    expect(result.stdout).toContain('unkernel ready');
  });
});
