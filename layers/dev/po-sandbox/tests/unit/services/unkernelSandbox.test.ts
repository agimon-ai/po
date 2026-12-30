import fs from 'node:fs';

import { describe, expect, it } from 'vitest';

import { CLI_VERSION_REQUIRED } from '../../../src/services/systemSandbox';
import { MAX_MEMORY_MIB } from '../../../src/services/unkernelGuest';
import {
  RUNNER_OUTSIDE_INSTALL,
  UnkernelSandboxes,
  unkernelCacheDirectory,
  unkernelDiskDirectory,
} from '../../../src/services/unkernelSandbox';
import { workspaceKey } from '../../../src/services/workspacePlan';
import { path } from '../../hostPath';
import { nativeFixture, PID, PORT, tempDir } from './nativeSandboxFixture';

describe('UnkernelSandboxes', () => {
  it('launches the runner under Seatbelt with its config, cache and disk writable', async () => {
    const t = nativeFixture();
    const sandboxes = t.unkernel();
    await sandboxes.ready;
    expect(sandboxes.availability()).toEqual({ state: 'available' });
    await sandboxes.start({ id: 'w1', root: t.root });
    expect(sandboxes.status('w1')).toMatchObject({ state: 'running', port: PORT, pid: PID });

    const [spawned] = t.state.spawned;
    const sandboxDir = path.join(t.poHome, 'sandboxes', 'w1');
    const configPath = path.join(sandboxDir, 'unkernel-runner.json');
    expect(spawned?.command).toBe('/usr/bin/sandbox-exec');
    expect(spawned?.args.slice(2, 4)).toEqual([t.nodePath, t.entry]);
    expect(spawned?.args[4]).toBe(configPath);
    expect(spawned?.args[5]).toMatch(/sandbox-tokens/u);
    expect(spawned?.env.UNKERNEL_CACHE_DIR).toBe(unkernelCacheDirectory(path, t.poHome));
    const profile = spawned?.args[1] ?? '';
    expect(profile).toContain(`(subpath "${unkernelCacheDirectory(path, t.poHome)}")`);
    expect(profile).toContain(`(subpath "${unkernelDiskDirectory(path, t.poHome)}")`);

    // The guest gets the workspace, P and the shelf at their host paths, and a fixed memory ceiling.
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    expect(config).toMatchObject({
      workspaceId: 'w1',
      root: t.root,
      sandboxDir,
      shelf: expect.stringMatching(/po-host-artifacts$/u),
      port: PORT,
      poVersion: '1.2.3',
      memoryMiB: MAX_MEMORY_MIB,
      cpus: 2,
      cacheDir: unkernelCacheDirectory(path, t.poHome),
      dataDisk: path.join(unkernelDiskDirectory(path, t.poHome), `${await workspaceKey('w1')}.img`),
    });
    expect(fs.statSync(configPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(unkernelDiskDirectory(path, t.poHome)).mode & 0o777).toBe(0o700);
    const record = path.join(t.poHome, 'sandbox-state', 'unkernel', `${await workspaceKey('w1')}.json`);
    expect(fs.existsSync(record)).toBe(true);

    // A reloaded hub adopts the same runner instead of starting another.
    const next = t.unkernel();
    await next.start({ id: 'w1', root: t.root });
    expect(t.state.spawned).toHaveLength(1);

    await next.stop('w1');
    expect(t.state.alive).toBe(false);
    expect(fs.existsSync(record)).toBe(false);
    sandboxes.dispose();
    next.dispose();
  });

  it('reports the last line of a failed runner check, such as a Node without JSPI', async () => {
    const t = nativeFixture({ check: { exitCode: 1, stdout: '', stderr: 'loading\nThis Node lacks JSPI.\n' } });
    const sandboxes = t.unkernel();
    await sandboxes.ready;
    expect(sandboxes.availability()).toEqual({ state: 'unavailable', reason: 'This Node lacks JSPI.' });
    await expect(sandboxes.start({ id: 'w1', root: t.root })).rejects.toThrow('This Node lacks JSPI.');
    expect(t.state.spawned).toHaveLength(0);
    sandboxes.dispose();
  });

  it('refuses a missing optional peer and a runner outside the install', async () => {
    const missing = nativeFixture({ entryThrows: true }).unkernel();
    await missing.ready;
    expect(missing.availability()).toEqual({
      state: 'unavailable',
      reason: 'The unkernel runner is missing: Cannot find module unkernel',
    });
    missing.dispose();

    const t = nativeFixture({ entry: path.join(tempDir('po-unk-out-'), 'unkernelRunner.mjs') });
    const outside = t.unkernel();
    await outside.ready;
    expect(outside.availability()).toEqual({ state: 'unavailable', reason: RUNNER_OUTSIDE_INSTALL });
    expect(t.commands.some((argv) => argv[2] === '--check')).toBe(false);
    outside.dispose();
  });

  it('requires an exact CLI version before checking the runner', async () => {
    const t = nativeFixture();
    const sandboxes = new UnkernelSandboxes({
      ...t.options,
      distribution: { ...t.options.distribution!, version: 'latest' },
      runnerEntry: async () => t.entry,
    });
    await sandboxes.ready;
    expect(sandboxes.availability()).toEqual({ state: 'unavailable', reason: CLI_VERSION_REQUIRED });
    expect(t.commands.some((argv) => argv[2] === '--check')).toBe(false);
    sandboxes.dispose();
  });

  it('reports unavailable on Windows without invoking the runner check', async () => {
    const t = nativeFixture();
    const sandboxes = new UnkernelSandboxes({
      ...t.options,
      host: { ...t.options.host, platform: () => 'win32' },
      runnerEntry: async () => t.entry,
    });
    await sandboxes.ready;
    expect(sandboxes.availability()).toEqual({
      state: 'unavailable',
      reason: 'The unkernel sandbox is not available on Windows. Use the container sandbox.',
    });
    expect(t.commands.some((argv) => argv[2] === '--check')).toBe(false);
    sandboxes.dispose();
  });
});
