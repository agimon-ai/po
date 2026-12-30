import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';

import { ModuleLoader } from '@agimon-ai/po-contract';
import { createNodePlatform, createNodePlatformBaseLayer } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it } from 'vitest';

import { freeLoopbackPort } from '../../../src/services/loopbackPort';
import {
  createLoopbackForwarder,
  createSandboxProcessHost,
  createShortSocketDir,
  fileExists,
  hostAddresses,
  hubPid,
  platform,
  readRunnerBootstrap,
  removeShortSocketDir,
  resolveRunnerEntry,
  signalPid,
  signalProcessGroup,
  spawnDetached,
  verifyOwnedSocketDir,
  verifySelfContainedInstall,
} from '../../../src/services/sandboxProcessHost';
import type { SandboxRunnerFs } from '../../../src/services/sandboxProcessHost/type';
import { path } from '../../hostPath';

const GONE_PID = 2 ** 22 + 12_345;
const nodePlatform = createNodePlatform();
const moduleLoader = Effect.runSync(
  Effect.gen(function* () {
    return yield* ModuleLoader;
  }).pipe(Effect.provide(createNodePlatformBaseLayer())),
);
const runnerFs: SandboxRunnerFs = {
  readUtf8: (filePath) => fs.readFile(filePath, 'utf8'),
  exists: async (filePath) => {
    try {
      await fs.access(filePath);
      return true;
    } catch {
      return false;
    }
  },
};

const temps: string[] = [];
afterEach(async () => {
  for (const dir of temps.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});

async function tempDir(): Promise<string> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'po-host-test-')));
  temps.push(dir);
  return dir;
}

async function writeFile(file: string, text = ''): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
}

describe('sandbox process host', () => {
  it('reports this process and signals only live ones', () => {
    expect(platform(nodePlatform.hostProcess)).toBe(process.platform);
    expect(hubPid(nodePlatform.hostProcess)).toBe(process.pid);
    expect(signalPid(nodePlatform.hostProcess, process.pid, 0)).toBe(true);
    expect(signalPid(nodePlatform.hostProcess, GONE_PID, 0)).toBe(false);
    expect(signalProcessGroup(nodePlatform.hostProcess, GONE_PID, 'SIGTERM')).toBe(false);
  });

  it('starts a detached process with its output in an owner-only log', async () => {
    const dir = await tempDir();
    const logFile = path.join(dir, 'out.log');
    const { pid } = await spawnDetached(nodePlatform, process.execPath, ['-e', 'console.log("hello")'], {
      cwd: dir,
      env: {},
      logFile,
    });
    expect(pid).toBeGreaterThan(0);
    await expect.poll(() => signalPid(nodePlatform.hostProcess, pid, 0), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => fs.readFile(logFile, 'utf8')).toContain('hello');
    expect((await fs.stat(logFile)).mode & 0o777).toBe(0o600);
  });

  it('rejects a command that cannot start', async () => {
    const dir = await tempDir();
    await expect(
      spawnDetached(nodePlatform, 'po-sandbox-missing-binary', [], {
        cwd: dir,
        env: {},
        logFile: path.join(dir, 'log'),
      }),
    ).rejects.toThrow();
  });

  it('creates, verifies and removes only owner-only socket directories', async () => {
    const dir = await createShortSocketDir(nodePlatform);
    expect(await verifyOwnedSocketDir(nodePlatform, dir)).toBe(true);
    expect(await verifyOwnedSocketDir({}, dir)).toBe(false);
    await fs.chmod(dir, 0o755);
    expect(await verifyOwnedSocketDir(nodePlatform, dir)).toBe(false);
    await expect(removeShortSocketDir(nodePlatform, dir)).rejects.toThrow('not an owned socket directory');
    await fs.chmod(dir, 0o700);
    await removeShortSocketDir(nodePlatform, dir);
    expect(await fileExists(runnerFs, dir)).toBe(false);
    expect(await verifyOwnedSocketDir(nodePlatform, dir)).toBe(false);
  });

  it('refuses a symlinked socket directory', async () => {
    const real = await createShortSocketDir(nodePlatform);
    const link = `${real}-link`;
    await fs.symlink(real, link);
    try {
      expect(await verifyOwnedSocketDir(nodePlatform, link)).toBe(false);
    } finally {
      await fs.rm(link, { force: true });
      await fs.rm(real, { recursive: true, force: true });
    }
  });

  it('reads the runner bootstrap and lists host addresses', async () => {
    const dir = await tempDir();
    await writeFile(path.join(dir, 'config.json'), '{"port":1}');
    await writeFile(path.join(dir, 'token'), 'secret\n');
    await expect(
      readRunnerBootstrap(runnerFs, path.join(dir, 'config.json'), path.join(dir, 'token')),
    ).resolves.toEqual({
      config: { port: 1 },
      token: 'secret',
    });
    expect(await fileExists(runnerFs, path.join(dir, 'token'))).toBe(true);
    expect(hostAddresses(nodePlatform.hostProcess).every((address) => typeof address === 'string')).toBe(true);
  });

  it('accepts only an install whose server and dependencies resolve inside its root', async () => {
    const installHost = { localFiles: nodePlatform.localFiles, moduleLoader };
    const root = await tempDir();
    const entry = path.join(root, 'dist', 'server.mjs');
    await writeFile(entry);
    await expect(
      verifySelfContainedInstall(path, path.join(root, 'missing'), root, installHost),
    ).resolves.toMatchObject({
      ok: false,
      reason: expect.stringContaining('could not be read'),
    });
    const outside = await tempDir();
    await writeFile(path.join(outside, 'server.mjs'));
    await expect(
      verifySelfContainedInstall(path, path.join(outside, 'server.mjs'), root, installHost),
    ).resolves.toMatchObject({
      reason: 'The Po server entry resolves outside its install root.',
    });
    await expect(verifySelfContainedInstall(path, entry, root, installHost)).resolves.toMatchObject({
      ok: false,
    });

    await writeFile(path.join(root, 'node_modules', '@agimon-ai', 'po-core', 'package.json'), '{}');
    await writeFile(path.join(outside, 'effect', 'package.json'), '{}');
    await fs.symlink(path.join(outside, 'effect'), path.join(root, 'node_modules', 'effect'));
    await expect(verifySelfContainedInstall(path, entry, root, installHost)).resolves.toMatchObject({
      reason: expect.stringContaining('from outside its install root'),
    });

    // A fresh root: Node caches module resolution per entry.
    const contained = await tempDir();
    const containedEntry = path.join(contained, 'dist', 'server.mjs');
    await writeFile(containedEntry);
    await writeFile(path.join(contained, 'node_modules', '@agimon-ai', 'po-core', 'package.json'), '{}');
    await writeFile(path.join(contained, 'node_modules', 'effect', 'package.json'), '{}');
    await expect(verifySelfContainedInstall(path, containedEntry, contained, installHost)).resolves.toEqual({
      ok: true,
    });
  });

  it('finds the built runner beside a built module or under dist from a source module', async () => {
    const root = await tempDir();
    await writeFile(path.join(root, 'dist', 'bin', 'unkernelRunner.mjs'));
    await expect(
      resolveRunnerEntry(path, nodePlatform.localFiles, path.join(root, 'src', 'a', 'mod.ts')),
    ).resolves.toBe(path.join(root, 'dist', 'bin', 'unkernelRunner.mjs'));
    await expect(resolveRunnerEntry(path, nodePlatform.localFiles, path.join(root, 'dist', 'mod.mjs'))).resolves.toBe(
      path.join(root, 'dist', 'bin', 'unkernelRunner.mjs'),
    );
    const empty = await tempDir();
    await expect(resolveRunnerEntry(path, nodePlatform.localFiles, path.join(empty, 'mod.mjs'))).rejects.toThrow(
      'Cannot find bin/unkernelRunner.mjs',
    );
  });

  it('forwards each loopback connection into a fresh guest stream', async () => {
    const port = await freeLoopbackPort(nodePlatform.hostNetwork);
    // An echo guest: what the connection writes comes straight back.
    const forwarder = await createLoopbackForwarder(
      nodePlatform.hostNetwork,
      port,
      async () => new TransformStream<Uint8Array, Uint8Array>(),
    );
    try {
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1', () => socket.write('ping'));
        socket.once('data', (data) => {
          resolve(data.toString());
          socket.destroy();
        });
        socket.once('error', reject);
      });
      expect(reply).toBe('ping');
    } finally {
      await forwarder.close();
    }
  });

  it('drops a connection whose guest stream cannot open', async () => {
    const port = await freeLoopbackPort(nodePlatform.hostNetwork);
    const forwarder = await createLoopbackForwarder(nodePlatform.hostNetwork, port, async () => {
      throw new Error('guest gone');
    });
    try {
      await new Promise<void>((resolve) => {
        const socket = net.connect(port, '127.0.0.1');
        socket.once('close', () => resolve());
        socket.once('error', () => undefined);
      });
    } finally {
      await forwarder.close();
    }
  });

  it('rejects loopback port allocation when hostNetwork.allocateLoopbackPort is unavailable', async () => {
    await expect(freeLoopbackPort({})).rejects.toThrow(
      'Host network loopback port allocation is not available on this runtime.',
    );
  });

  it('delegates loopback port allocation to hostNetwork.allocateLoopbackPort', async () => {
    const port = await freeLoopbackPort({ allocateLoopbackPort: async () => 43210 });
    expect(port).toBe(43210);
  });

  it('fails closed when optional host services are unavailable on the runtime', async () => {
    await expect(createShortSocketDir({})).rejects.toThrow('Host private socket directory service is not available');
    await expect(removeShortSocketDir({}, '/tmp/missing')).rejects.toThrow(
      'Host private socket directory service is not available',
    );
    expect(() => hostAddresses({})).toThrow('Host network interface listing service is not available');
    const host = createSandboxProcessHost({
      hostRuntime: nodePlatform.hostRuntime,
      hostProcess: nodePlatform.hostProcess,
      moduleLoader,
    });
    expect(host.platform()).toBe(process.platform);
    expect(host.hubPid()).toBe(process.pid);
    expect(host.signalPid(GONE_PID, 0)).toBe(false);
    expect(host.signalProcessGroup(GONE_PID, 'SIGTERM')).toBe(false);
    const dir = await host.createShortSocketDir();
    try {
      expect(await host.verifyOwnedSocketDir(dir)).toBe(true);
    } finally {
      await host.removeShortSocketDir(dir);
    }
  });

  it('handles signalPid and signalProcessGroup outcomes and unsupported signals', () => {
    const eperm = Object.assign(new Error('EPERM'), { code: 'EPERM' });
    const eio = Object.assign(new Error('EIO'), { code: 'EIO' });
    expect(signalProcessGroup({ kill: () => true }, 42, 'SIGTERM')).toBe(true);
    expect(() =>
      signalProcessGroup(
        {
          kill: () => {
            throw eio;
          },
        },
        42,
        'SIGTERM',
      ),
    ).toThrow('EIO');
    expect(
      signalPid(
        {
          kill: () => {
            throw eperm;
          },
        },
        42,
        0,
      ),
    ).toBe(true);
    expect(
      signalPid(
        {
          kill: () => {
            throw eperm;
          },
        },
        42,
        'SIGTERM',
      ),
    ).toBe(false);
    expect(() =>
      signalPid(
        {
          kill: () => {
            throw eio;
          },
        },
        42,
        0,
      ),
    ).toThrow('EIO');
    expect(() => signalPid({ kill: () => true }, 42, 'SIGALRM' as never)).toThrow('Unsupported process signal');
  });
});
