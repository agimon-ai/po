import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { terminalSocketPath } from '../../../src/services/NativeTerminalService/terminalSocket';
import {
  type RmuxCommandArgument,
  type RmuxTerminalClient,
  type RmuxTerminalPane,
  type RmuxTerminalSession,
} from '../../../src/services/NativeTerminalService/types';
import { ensureExecutablePayload, NativeTerminalService } from '../../../src/services/workflowHost/nativeTerminal';

const SPAWN_INPUT = {
  command: 'run.sh',
  args: ['--check'],
  cwd: '/repo',
  env: { TOKEN: 'secret' },
  runKey: 'auth-run',
};

/** The environment file the gate script sources: the argument right after the gate path. */
function environmentFileOf(args: readonly unknown[]): string {
  const gateIndex = args.indexOf('workflow-mcp-gate');
  return String(args[gateIndex + 2]);
}

function harness() {
  let finish: (state: { status?: number }) => void = () => undefined;
  let screen = '';
  const writes: string[] = [];
  const resizes: Array<{ width: number; height: number }> = [];
  const exited = new Promise<{ status?: number }>((resolve) => {
    finish = resolve;
  });
  const pane: RmuxTerminalPane = {
    captureText: async () => screen,
    sendText: async (text) => {
      writes.push(text);
    },
    resize: async (options) => {
      resizes.push(options);
    },
  };
  const kill = vi.fn(async () => undefined);
  const session: RmuxTerminalSession = { pane: () => pane, kill };
  const cmd = vi.fn(async (...args: RmuxCommandArgument[]) => {
    if (args[0] === 'display-message') {
      const state = await exited;
      return { stdout: `1:${state.status ?? 0}` };
    }
    return { stdout: args[0] === 'new-session' ? '4242\n' : '' };
  });
  const client: RmuxTerminalClient = {
    listSessions: vi.fn(async () => []),
    capabilities: async () => ({}),
    cmd,
    session: () => session,
  };
  const platform = createNodePlatform({ homeDirectory: os.tmpdir(), temporaryDirectory: os.tmpdir() });
  const service = new NativeTerminalService(
    {
      cwd: os.tmpdir(),
      homeDirectory: os.tmpdir(),
      temporaryDirectory: os.tmpdir(),
      environment: {},
      fs: platform.env(os.tmpdir()),
      path: platform.path,
      hostRuntime: platform.hostRuntime,
      hostProcess: platform.hostProcess,
      hostNetwork: platform.hostNetwork,
      hostTerminal: platform.hostTerminal,
      moduleLoader: platform.moduleLoader,
    },
    { createClient: async () => client },
  );
  return {
    service,
    client,
    cmd,
    kill,
    writes,
    resizes,
    show: (value: string) => {
      screen = value;
    },
    exit: (status: number) => finish({ status }),
  };
}

describe('NativeTerminalService', () => {
  it('kills only old-run prefixes and legacy socket refs without an in-memory map', async () => {
    const test = harness();
    const names = ['workflow-run-1-pane', 'workflow-run-10-pane', 'workflow-legacy', 'unrelated'];
    vi.mocked(test.client.listSessions).mockResolvedValue(names.map((session_name) => ({ session_name })));
    const session = vi.spyOn(test.client, 'session');
    await test.service.killRunPanes('run-1', [terminalSocketPath('po-workflow-steps', 'workflow-legacy', os.tmpdir())]);
    expect(session.mock.calls).toEqual([['workflow-run-1-pane'], ['workflow-legacy']]);
    expect(test.kill).toHaveBeenCalledTimes(2);
  });

  it('allows an unreachable endpoint but propagates inspection and kill errors', async () => {
    const test = harness();
    vi.mocked(test.client.listSessions).mockRejectedValueOnce(new Error('no server running'));
    await expect(test.service.killRunPanes('run-1', [])).resolves.toBeUndefined();
    vi.mocked(test.client.listSessions).mockRejectedValueOnce(new Error('invalid JSON'));
    await expect(test.service.killRunPanes('run-1', [])).rejects.toThrow('invalid JSON');
    vi.mocked(test.client.listSessions).mockResolvedValueOnce([{ session_name: 'workflow-run-1-pane' }]);
    test.kill.mockRejectedValueOnce(new Error('kill failed'));
    await expect(test.service.killRunPanes('run-1', [])).rejects.toThrow('kill failed');
  });

  it('reports unavailable when RMUX cannot be resolved', async () => {
    const service = new NativeTerminalService(
      {
        cwd: os.tmpdir(),
        homeDirectory: os.tmpdir(),
        temporaryDirectory: os.tmpdir(),
        environment: {},
      },
      { createClient: async () => undefined },
    );
    expect(await service.available()).toBe(false);
  });

  it('launches the workflow in a detached RMUX session with its environment', async () => {
    const test = harness();
    expect(await test.service.spawn(SPAWN_INPUT)).toEqual({ pid: 4242 });
    const args = test.cmd.mock.calls[0] ?? [];
    expect(args).toContain('new-session');
    expect(args).toContain('auth-run');
    expect(args).toContain('/repo');
    expect(args).toContain('run.sh');
    expect(args).toContain('--check');
    // The environment is sourced from a private file, never passed on RMUX's command line.
    expect(args).not.toContain('TOKEN=secret');
    const script = fs.readFileSync(environmentFileOf(args), 'utf8');
    expect(script).toContain(`export TOKEN='secret'`);
    expect(script).toContain(`export TERM='xterm-256color'`);
    expect(fs.statSync(environmentFileOf(args)).mode & 0o777).toBe(0o600);
  });

  it('keeps the RMUX command short however large the environment is', async () => {
    const test = harness();
    const env = Object.fromEntries(Array.from({ length: 200 }, (_, index) => [`HOST_VAR_${index}`, 'x'.repeat(1024)]));
    await test.service.spawn({ ...SPAWN_INPUT, env });
    const args = test.cmd.mock.calls[0] ?? [];
    const length = args.filter((arg) => typeof arg === 'string' || typeof arg === 'number').join(' ').length;
    expect(length).toBeLessThan(4096);
    expect(fs.readFileSync(environmentFileOf(args), 'utf8')).toContain(`export HOST_VAR_199='${'x'.repeat(1024)}'`);
  });

  it('writes values a shell reads back exactly, and keeps unexportable names as env arguments', async () => {
    const test = harness();
    const value = `it's "quoted" $HOME \\ and\nspans lines`;
    await test.service.spawn({ ...SPAWN_INPUT, env: { MESSAGE: value, 'dotted.name': 'kept' } });
    const args = test.cmd.mock.calls[0] ?? [];
    expect(args).toContain('dotted.name=kept');
    const read = spawnSync('/bin/sh', ['-c', '. "$1"; printf %s "$MESSAGE"', 'sh', environmentFileOf(args)], {
      encoding: 'utf8',
    });
    expect(read.stdout).toBe(value);
  });

  it('reads the RMUX screen without an in-process emulator', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    test.show('earlier output\nnext line\n\n');
    const viewer = await test.service.attach('auth-run', 80, 24);
    expect(await viewer.snapshot()).toEqual(['earlier output', 'next line']);
  });

  it('tracks independent viewers without duplicating terminal state', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    const panel = await test.service.attach('auth-run', 80, 24);
    const tab = await test.service.attach('auth-run', 120, 40);
    expect(test.service.viewerCount('auth-run')).toBe(2);
    panel.detach();
    expect(test.service.viewerCount('auth-run')).toBe(1);
    tab.detach();
    expect(test.service.viewerCount('auth-run')).toBe(0);
    expect(test.service.isHosted('auth-run')).toBe(true);
  });

  it('forwards input and resize operations to the pane', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    const viewer = await test.service.attach('auth-run', 80, 24);
    await viewer.write('y\r');
    await viewer.resize(120, 40);
    expect(test.writes).toEqual(['y\r']);
    expect(test.resizes).toEqual([
      { width: 80, height: 24 },
      { width: 120, height: 40 },
    ]);
  });

  it('reports the exit code and stops accepting input after exit', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    const viewer = await test.service.attach('auth-run', 80, 24);
    expect(test.service.exitOf('auth-run')).toEqual({ exited: false });
    test.exit(3);
    expect(await test.service.ended('auth-run')).toBe(3);
    expect(test.service.exitOf('auth-run')).toEqual({ exited: true, exitCode: 3 });
    await viewer.write('y');
    expect(test.writes).toEqual([]);
  });

  it('kills a live RMUX session and forgets the run', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    await test.service.kill('auth-run');
    expect(test.kill).toHaveBeenCalledOnce();
    expect(test.service.isHosted('auth-run')).toBe(false);
  });

  it('removes the completed RMUX session when forgetting the run', async () => {
    const test = harness();
    await test.service.spawn(SPAWN_INPUT);
    test.exit(0);
    await test.service.ended('auth-run');
    await test.service.kill('auth-run');
    expect(test.kill).toHaveBeenCalledOnce();
  });
});

describe('native terminal failure boundaries', () => {
  it('refuses to launch when the admitted RMUX client is unavailable', async () => {
    const service = new NativeTerminalService(
      {
        cwd: os.tmpdir(),
        homeDirectory: os.tmpdir(),
        temporaryDirectory: os.tmpdir(),
        environment: {},
      },
      { createClient: async () => undefined },
    );
    await expect(service.spawn(SPAWN_INPUT)).rejects.toThrow('RMUX did not load');
  });

  it('treats unknown run observations and cleanup as empty operations', async () => {
    const test = harness();
    expect(test.service.exitOf('unknown')).toBeUndefined();
    expect(test.service.viewerCount('unknown')).toBe(0);
    await expect(test.service.ended('unknown')).resolves.toBe(0);
    await expect(test.service.kill('unknown')).resolves.toBeUndefined();
    await expect(test.service.attach('unknown', 80, 24)).rejects.toThrow();
    expect(test.cmd).not.toHaveBeenCalled();
  });

  it('cleans private environment files when creating an RMUX session fails', async () => {
    const test = harness();
    test.cmd.mockRejectedValueOnce(new Error('daemon unavailable'));
    await expect(test.service.spawn(SPAWN_INPUT)).rejects.toThrow('daemon unavailable');
    const args = test.cmd.mock.calls[0] ?? [];
    expect(fs.existsSync(environmentFileOf(args))).toBe(false);
    expect(test.kill).not.toHaveBeenCalled();
    expect(test.service.isHosted('auth-run')).toBe(false);
  });

  it('reaps a partially created session and preserves the setup failure even if killing fails', async () => {
    const test = harness();
    test.cmd.mockResolvedValueOnce({ stdout: '4242' }).mockRejectedValueOnce(new Error('remain-on-exit failed'));
    test.kill.mockRejectedValueOnce(new Error('already exited'));
    await expect(test.service.spawn(SPAWN_INPUT)).rejects.toMatchObject({
      message: expect.stringContaining('remain-on-exit failed'),
      errors: [new Error('remain-on-exit failed'), new Error('already exited')],
    });
    expect(test.kill).toHaveBeenCalledOnce();
    expect(fs.existsSync(environmentFileOf(test.cmd.mock.calls[0] ?? []))).toBe(false);
    expect(test.service.isHosted('auth-run')).toBe(false);
  });

  it.each(['invalid', '0', '1.5'])('rejects an unusable pane pid rather than returning it: %s', async (pid) => {
    const test = harness();
    test.cmd.mockResolvedValueOnce({ stdout: pid });
    await expect(test.service.spawn(SPAWN_INPUT)).rejects.toThrow('invalid pane pid');
    expect(test.kill).toHaveBeenCalledOnce();
    test.exit(0);
    await test.service.ended('auth-run');
    expect(test.service.isHosted('auth-run')).toBe(false);
  });
});

const PUBLISHED_MODE = 0o644;
const EXECUTABLE_BITS = 0o111;

describe('ensureExecutablePayload', () => {
  const directories: string[] = [];
  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it('makes every published payload file runnable, not just the launcher', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-rmux-payload-'));
    directories.push(directory);
    const vendor = path.join(directory, 'vendor');
    // The three files the prebuilt packages ship, at the mode npm publishes them with.
    const files = [
      path.join(vendor, 'bin', 'rmux'),
      path.join(vendor, 'bin', 'rmux-daemon'),
      path.join(vendor, 'libexec', 'rmux', 'rmux'),
    ];
    for (const file of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'rmux', { mode: PUBLISHED_MODE });
    }

    const platform = createNodePlatform();
    await ensureExecutablePayload(files[0] as string, {
      fs: platform.env(vendor),
      hostProcess: platform.hostProcess,
      path: platform.path,
    });

    for (const file of files) expect(fs.statSync(file).mode & EXECUTABLE_BITS).not.toBe(0);
  });

  it('leaves a stand-alone override alone apart from itself', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-rmux-override-'));
    directories.push(directory);
    const binary = path.join(directory, 'rmux');
    const neighbour = path.join(directory, 'notes.txt');
    fs.writeFileSync(binary, 'rmux', { mode: PUBLISHED_MODE });
    fs.writeFileSync(neighbour, 'notes', { mode: PUBLISHED_MODE });

    const platform = createNodePlatform();
    await ensureExecutablePayload(binary, {
      fs: platform.env(directory),
      hostProcess: platform.hostProcess,
      path: platform.path,
    });

    expect(fs.statSync(binary).mode & EXECUTABLE_BITS).not.toBe(0);
    expect(fs.statSync(neighbour).mode & EXECUTABLE_BITS).toBe(0);
  });
});
