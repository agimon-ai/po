import fs from 'node:fs';
import os from 'node:os';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach } from 'vitest';

import type { CommandResult } from '../../../src/services/processIdentity/type';
import { sha256 } from '../../../src/services/sandboxDigest';
import type { SelfContainedInstall } from '../../../src/services/sandboxProcessHost/type';
import type { SystemSandboxOptions } from '../../../src/services/systemSandbox/type';
import { UnkernelSandboxes } from '../../../src/services/unkernelSandbox';
import { path } from '../../hostPath';

export const PID = 4242;
/** A detached `setsid` child: outside the leader's tree, but it keeps the instance marker. */
export const CHILD = 5151;
export const PORT = 45_678;
const LSTART = 'Mon Dec  9 10:00:00 2026';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

export function tempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

export interface FixtureOverrides {
  readonly check?: CommandResult;
  readonly entry?: string;
  readonly entryThrows?: boolean;
  readonly install?: SelfContainedInstall;
  readonly socketDirOwned?: boolean;
  readonly detachedChild?: boolean;
}

/** A real temp tree (macOS paths canonical) with a fake macOS process host: one leader that owns its port. */
export function nativeFixture(overrides: FixtureOverrides = {}) {
  const tmp = tempDir('po-native-');
  const home = path.join(tmp, 'home');
  const poHome = path.join(home, '.po');
  const root = path.join(tmp, 'ws');
  const installRoot = path.join(tmp, 'install');
  const nodePath = path.join(installRoot, 'bin', 'node');
  const entry = overrides.entry ?? path.join(installRoot, 'dist', 'bin', 'unkernelRunner.mjs');
  for (const dir of [poHome, root, path.dirname(nodePath), path.dirname(entry)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(nodePath, '');
  fs.writeFileSync(entry, '');
  const state = {
    alive: false,
    childAlive: false,
    startTime: LSTART,
    socketDirOwned: overrides.socketDirOwned ?? true,
    marker: '',
    spawned: [] as { command: string; args: readonly string[]; env: Record<string, string> }[],
    signals: [] as [number, string | number][],
  };
  const commands: string[][] = [];
  let tokens = 0;
  const ok = (stdout = '') => ({ exitCode: 0, stdout, stderr: '' });
  const none = { exitCode: 1, stdout: '', stderr: '' };
  const run = async (argv: readonly string[]): Promise<CommandResult> => {
    commands.push([...argv]);
    if (argv[0] === '/usr/bin/sandbox-exec') return ok();
    if (argv[2] === '--check') return overrides.check ?? ok('unkernel ready');
    if (argv[0] === 'ps' && argv[1] === '-ww')
      return state.alive ? ok(`${state.startTime} ${nodePath} ${entry}\n`) : none;
    if (argv[0] === 'ps' && argv[1] === '-axo') return ok(state.alive ? `${String(PID)} 1\n` : '');
    if (argv[0] === 'ps' && argv[1] === 'eww')
      return ok(state.childAlive ? `${String(CHILD)} node PO_SANDBOX_INSTANCE=${state.marker}\n` : '');
    if (argv[0] === 'lsof' && argv[1] === '-nP') return state.alive ? ok(`p${String(PID)}\n`) : none;
    return ok();
  };
  const options: SystemSandboxOptions = {
    fs: createNodePlatform({ homeDirectory: home, temporaryDirectory: tmp }).env(tmp),
    host: {
      spawnDetached: async (command, args, spawnOptions) => {
        state.spawned.push({ command, args, env: { ...spawnOptions.env } });
        state.marker = spawnOptions.env.PO_SANDBOX_INSTANCE ?? '';
        state.alive = true;
        state.childAlive = overrides.detachedChild ?? false;
        return { pid: PID };
      },
      signalProcessGroup: (pid, signal) => {
        state.signals.push([-pid, signal]);
        state.alive = false;
        return true;
      },
      signalPid: (pid, signal) => {
        if (signal === 0) return pid === CHILD ? state.childAlive : state.alive;
        state.signals.push([pid, signal]);
        // The SIGKILL escalation waits 10 s of real time, so the fixture child already dies on SIGTERM.
        if (pid === CHILD) state.childAlive = false;
        return true;
      },
      platform: () => 'darwin',
      hubPid: () => 1,
      verifySelfContainedInstall: async () => overrides.install ?? { ok: true },
      createShortSocketDir: async () => fs.mkdtempSync(path.join(tmp, 's')),
      verifyOwnedSocketDir: async () => state.socketDirOwned,
      removeShortSocketDir: async (dir) => fs.rmSync(dir, { recursive: true, force: true }),
    },
    run,
    environment: { HOME: home },
    poHome,
    workspacesFile: path.join(poHome, 'agent', 'server', 'workspaces.json'),
    distribution: {
      version: '1.2.3',
      catalogPackages: [],
      runtime: { nodePath, serverEntry: path.join(installRoot, 'dist', 'server.mjs'), installRoot, hubPort: 7777 },
    },
    recheckMs: 60_000,
    startTimeoutMs: 1000,
    allocatePort: async () => PORT,
    createToken: () => `token-${String(++tokens).padStart(16, '0')}`,
    setMode: async (file, mode) => fs.chmodSync(file, mode),
    probe: async () => (state.alive ? 200 : undefined),
    path,
    invocation: { runExit: Effect.runPromiseExit },
    sha256,
    onNotice: () => undefined,
  };
  const unkernel = () =>
    new UnkernelSandboxes({
      ...options,
      runnerEntry: async () => {
        if (overrides.entryThrows) throw new Error('Cannot find module unkernel');
        return entry;
      },
    });
  return { tmp, home, poHome, root, nodePath, entry, state, commands, options, unkernel };
}
