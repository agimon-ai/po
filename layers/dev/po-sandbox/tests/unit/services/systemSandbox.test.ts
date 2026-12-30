import fs from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import {
  CLI_VERSION_REQUIRED,
  RUNTIME_REQUIRED,
  SystemSandboxes,
  WINDOWS_UNAVAILABLE,
} from '../../../src/services/systemSandbox';
import type { SystemSandboxOptions } from '../../../src/services/systemSandbox/type';
import { workspaceKey } from '../../../src/services/workspacePlan';
import { path } from '../../hostPath';
import { nativeFixture } from './nativeSandboxFixture';

async function availability(options: SystemSandboxOptions) {
  const sandboxes = new SystemSandboxes(options);
  await sandboxes.ready;
  sandboxes.dispose();
  return sandboxes.availability();
}

describe('SystemSandboxes availability', () => {
  it('rejects checkouts and the desktop app, non-exact versions, pnpm store installs and Windows', async () => {
    const t = nativeFixture();
    const { distribution } = t.options;
    expect(await availability({ ...t.options, distribution: { version: '1.2.3', catalogPackages: [] } })).toEqual({
      state: 'unavailable',
      reason: RUNTIME_REQUIRED,
    });
    expect(await availability({ ...t.options, distribution: { ...distribution!, version: '^1.2.3' } })).toEqual({
      state: 'unavailable',
      reason: CLI_VERSION_REQUIRED,
    });
    const store = 'The Po CLI install links effect/package.json from outside its install root (a pnpm store install).';
    expect(await availability(nativeFixture({ install: { ok: false, reason: store } }).options)).toEqual({
      state: 'unavailable',
      reason: store,
    });
    expect(await availability({ ...t.options, host: { ...t.options.host, platform: () => 'win32' } })).toEqual({
      state: 'unavailable',
      reason: WINDOWS_UNAVAILABLE,
    });
  });
});

describe('SystemSandboxes lifecycle', () => {
  it('interrupts an active health probe and reaps startup resources before rejecting', async () => {
    const t = nativeFixture({ detachedChild: true });
    const remove = vi.spyOn(t.options.host, 'removeShortSocketDir');
    let probing: AbortSignal | undefined;
    const sandboxes = new SystemSandboxes({
      ...t.options,
      probe: async (_port, _path, _token, signal) => {
        probing = signal;
        await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
        return undefined;
      },
    });
    const started = sandboxes.start({ id: 'a', root: t.root });
    await vi.waitFor(() => expect(probing).toBeDefined());
    sandboxes.dispose();
    await expect(started).rejects.toThrow('disposed');
    expect(probing?.aborted).toBe(true);
    expect(t.state.alive).toBe(false);
    expect(t.state.childAlive).toBe(false);
    expect(remove).toHaveBeenCalledOnce();
    expect(fs.existsSync(remove.mock.calls[0]![0])).toBe(false);
  });

  it('releases a short socket directory on launch failure before there is a pid', async () => {
    const t = nativeFixture();
    const remove = vi.spyOn(t.options.host, 'removeShortSocketDir');
    vi.spyOn(t.options.host, 'spawnDetached').mockRejectedValue(new Error('spawn failed'));
    const sandboxes = new SystemSandboxes(t.options);
    await expect(sandboxes.start({ id: 'a', root: t.root })).rejects.toThrow('spawn failed');
    expect(remove).toHaveBeenCalledOnce();
    expect(fs.existsSync(remove.mock.calls[0]![0])).toBe(false);
    sandboxes.dispose();
  });

  it('can close before the first availability pass', async () => {
    const t = nativeFixture();
    const sandboxes = new SystemSandboxes(t.options);
    sandboxes.dispose();
    await sandboxes.ready;
    expect(t.commands).toEqual([]);
  });

  it('runs the contained server directly under Seatbelt with the hub port denied', async () => {
    const t = nativeFixture();
    const sandboxes = new SystemSandboxes(t.options);
    await sandboxes.start({ id: 'w1', root: t.root });
    const [spawned] = t.state.spawned;
    expect(spawned?.args.slice(2, 5)).toEqual([
      t.nodePath,
      t.options.distribution?.runtime?.serverEntry,
      '--contained',
    ]);
    expect(spawned?.args[1]).not.toContain('sandbox-runtimes');
    expect(spawned?.args[1]).toContain('(deny network-bind (local ip "localhost:7777"))');
    expect(spawned?.env).toMatchObject({ PO_HOME: path.join(t.poHome, 'sandboxes', 'w1'), PO_SANDBOX_NO_LOGSINK: '1' });
    expect(fs.existsSync(path.join(t.poHome, 'sandbox-state', 'system', `${await workspaceKey('w1')}.json`))).toBe(
      true,
    );
    await sandboxes.stop('w1');
    sandboxes.dispose();
  });

  it('starts the workspaces configured for it when the hub starts', async () => {
    const t = nativeFixture();
    fs.mkdirSync(path.dirname(t.options.workspacesFile), { recursive: true });
    fs.writeFileSync(
      t.options.workspacesFile,
      JSON.stringify([
        { id: 'w1', root: t.root, sandbox: 'system' },
        { id: 'w2', root: t.root, sandbox: 'container' },
      ]),
    );
    const sandboxes = new SystemSandboxes(t.options);
    await sandboxes.ready;
    expect(sandboxes.status('w1')).toMatchObject({ state: 'running' });
    expect(sandboxes.status('w2')).toBeUndefined();
    sandboxes.dispose();
  });

  it('never sends the token when another process holds the port', async () => {
    const t = nativeFixture();
    const run = t.options.run;
    const sandboxes = new SystemSandboxes({
      ...t.options,
      run: async (argv) =>
        argv[0] === 'lsof' && argv[1] === '-nP' ? { exitCode: 0, stdout: 'p999\n', stderr: '' } : run(argv),
      probe: async (_port, _path, token) => {
        expect(token).toBeUndefined();
        return 200;
      },
    });
    await expect(sandboxes.start({ id: 'w1', root: t.root })).rejects.toThrow('the token was not sent');
    sandboxes.dispose();
  });
});
