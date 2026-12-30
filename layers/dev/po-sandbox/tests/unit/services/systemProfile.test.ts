import { describe, expect, it } from 'vitest';

import { descendants, inspectProcess, verifyPortOwner } from '../../../src/services/processIdentity';
import type { CommandResult } from '../../../src/services/processIdentity/type';
import { assertSandboxPaths } from '../../../src/services/systemPolicy';
import { bwrapArgs, seatbeltProfile } from '../../../src/services/systemProfile';
import type { SystemProfileInput } from '../../../src/services/systemProfile/type';
import { path } from '../../hostPath';

const INPUT: SystemProfileInput = {
  root: '/work/w1',
  sandboxDir: '/po/sandboxes/w1',
  shelf: '/home/ada/.pi/agent/po-host-artifacts',
  tokenFile: '/po/sandbox-tokens/w1',
  nodePath: '/opt/node/bin/node',
  installRoot: '/opt/po',
  hubPort: 7777,
  homeDirectory: '/home/ada',
  poHome: '/po',
  agentDir: '/home/ada/.pi/agent',
  seedFiles: ['settings.json'],
  extraWritable: ['/po/sandbox-unkernel/cache'],
};
const PATHS = { poHome: '/po', agentDir: '/home/ada/.pi/agent', homeDirectory: '/home/ada', shelf: INPUT.shelf };

describe('seatbeltProfile', () => {
  it('denies by default, protects secrets and the hub port, and re-allows only its own token', () => {
    const profile = seatbeltProfile(path, INPUT);
    const lines = profile.trim().split('\n');
    expect(lines[1]).toBe('(deny default)');
    expect(profile).toContain('(subpath "/po/sandbox-unkernel/cache")');
    expect(profile).toContain('(deny network-bind (local ip "localhost:7777"))');
    expect(profile).toContain('(subpath "/home/ada/.ssh")');
    expect(profile).toContain('(deny file-read* file-write* (subpath "/po/sandbox-tokens"))');
    expect(profile).toContain('(deny file-write* (literal "/po/sandboxes/w1/settings.json"))');
    expect(lines.at(-1)).toBe('(allow file-read* (literal "/po/sandbox-tokens/w1"))');
  });
});

describe('bwrapArgs', () => {
  it('clears the environment, binds extra writable dirs and keeps the token and seeds read-only', () => {
    const args = bwrapArgs(path, INPUT, {
      command: '/opt/node/bin/node',
      args: ['server.mjs'],
      env: { HOME: '/po/sandboxes/w1/home' },
    });
    const joined = args.join(' ');
    expect(joined).toContain('--clearenv --setenv HOME /po/sandboxes/w1/home');
    expect(joined).toContain('--bind /po/sandbox-unkernel/cache /po/sandbox-unkernel/cache');
    expect(joined).toContain('--ro-bind /po/sandbox-tokens/w1 /po/sandbox-tokens/w1');
    expect(joined).toContain('--ro-bind /po/sandboxes/w1/settings.json /po/sandboxes/w1/settings.json');
    expect(joined).not.toContain('/run');
    expect(args.slice(-3)).toEqual(['--', '/opt/node/bin/node', 'server.mjs']);
  });
});

describe('assertSandboxPaths', () => {
  it('accepts a plain workspace and refuses roots that expose the host', () => {
    expect(() => assertSandboxPaths(path, '/work/w1', PATHS)).not.toThrow();
    expect(() => assertSandboxPaths(path, '/', PATHS)).toThrow('filesystem root');
    expect(() => assertSandboxPaths(path, '/home', PATHS)).toThrow('home directory');
    expect(() => assertSandboxPaths(path, 'work', PATHS)).toThrow('absolute');
    expect(() => assertSandboxPaths(path, '/work/a"b', PATHS)).toThrow('characters');
    expect(() => assertSandboxPaths(path, '/work/../etc', PATHS)).toThrow('canonical');
    expect(() => assertSandboxPaths(path, '/work/w1', { ...PATHS, socketDir: '/tmp/x.sock' })).toThrow('socket');
    expect(() => assertSandboxPaths(path, '/work/w1', { ...PATHS, shelf: '/home/ada/.pi' })).toThrow('agent directory');
  });
});

describe('processIdentity', () => {
  const deps = (outputs: Record<string, string>) => ({
    run: async (argv: readonly string[]): Promise<CommandResult> => {
      const stdout = outputs[argv[0] ?? ''];
      return stdout === undefined ? { exitCode: 1, stdout: '', stderr: '' } : { exitCode: 0, stdout, stderr: '' };
    },
    readText: async () => undefined,
    platform: 'darwin' as const,
    hubPid: 1,
  });

  it('walks the process tree and owns the port only when every listener is ours', async () => {
    const tree = deps({ ps: '10 1\n11 10\n12 11\n20 1\n', lsof: 'p11\n' });
    expect((await descendants(tree, 10)).toSorted((a, b) => a - b)).toEqual([10, 11, 12]);
    expect(await verifyPortOwner(tree, 5000, [10, 11, 12])).toBe(true);
    expect(await verifyPortOwner(deps({ lsof: 'p11\np20\n' }), 5000, [10, 11, 12])).toBe(false);
    expect(await verifyPortOwner(deps({}), 5000, [10])).toBe(false);
  });

  it('reads the kernel record and /proc/net/tcp on a Linux without procps or lsof', async () => {
    // 5000 is 0x1388; the listening socket's inode is 12345, held only by pid 11.
    const files: Record<string, string> = {
      '/proc/11/stat': `11 (node x) ${Array.from({ length: 25 }, (_, index) => String(index)).join(' ')}`,
      '/proc/11/cmdline': 'node\0server.mjs\0',
      '/proc/net/tcp': 'sl local rem st\n0: 0100007F:1388 00000000:0000 0A 0:0 0:0 0 1000 0 12345 1\n',
    };
    const linux = {
      run: async (argv: readonly string[]): Promise<CommandResult> =>
        argv[0] === 'find' && argv[1] === '/proc/11/fd'
          ? { exitCode: 0, stdout: '/proc/11/fd/3\n', stderr: '' }
          : { exitCode: 1, stdout: '', stderr: '' },
      readText: async (file: string) => files[file],
      platform: 'linux' as const,
      hubPid: 1,
    };
    expect(await inspectProcess(linux, 11)).toEqual({ startTime: '19', command: 'node server.mjs' });
    expect(await inspectProcess(linux, 12)).toBeUndefined();
    expect(await verifyPortOwner(linux, 5000, [11])).toBe(true);
    expect(await verifyPortOwner(linux, 5000, [11, 12])).toBe(true);
    expect(await verifyPortOwner(linux, 5001, [11])).toBe(false);
    expect(await verifyPortOwner(linux, 5000, [])).toBe(false);
  });
});
