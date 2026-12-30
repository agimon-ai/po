import { describe, expect, it } from 'vitest';

import {
  guestNetworkPolicy,
  MAX_MEMORY_MIB,
  parseRunnerConfig,
  runUnkernelGuest,
} from '../../../src/services/unkernelGuest';
import type { GuestKernel, UnkernelModule, UnkernelRunnerConfig } from '../../../src/services/unkernelGuest/type';

const CONFIG: UnkernelRunnerConfig = {
  workspaceId: 'w1',
  root: '/work/w1',
  sandboxDir: '/po/sandboxes/w1',
  shelf: '/pi/po-host-artifacts',
  port: 41_000,
  poVersion: '1.2.3',
  dataDisk: '/po/sandbox-unkernel/disks/w1.img',
  memoryMiB: 2048,
  cpus: 2,
  cacheDir: '/po/sandbox-unkernel/cache',
};

describe('parseRunnerConfig', () => {
  it('accepts a complete config and refuses relative paths, bad numbers and oversized memory', () => {
    expect(parseRunnerConfig(CONFIG)).toEqual(CONFIG);
    expect(() => parseRunnerConfig(null)).toThrow('not an object');
    expect(() => parseRunnerConfig({ ...CONFIG, cacheDir: undefined })).toThrow('lacks cacheDir');
    expect(() => parseRunnerConfig({ ...CONFIG, root: 'work' })).toThrow('root is not absolute');
    expect(() => parseRunnerConfig({ ...CONFIG, cpus: 0 })).toThrow('cpus is not a positive integer');
    expect(() => parseRunnerConfig({ ...CONFIG, port: 70_000 })).toThrow('out of range');
    expect(() => parseRunnerConfig({ ...CONFIG, memoryMiB: MAX_MEMORY_MIB + 1 })).toThrow('exceeds');
  });
});

describe('guestNetworkPolicy', () => {
  it('blocks host loopback, the gateway, metadata and host addresses, and allows the internet', () => {
    const allow = guestNetworkPolicy(['192.168.1.20']);
    const at = (host: string) => allow({ transport: 'tcp', host, port: 443 });
    expect(['127.0.0.1', '0.0.0.0', '10.0.2.2', '169.254.169.254', '192.168.1.20'].map(at)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
    expect(at('104.16.0.1')).toBe(true);
  });
});

function fakeUnkernel(installedVersion: string) {
  const calls: {
    exec: [string, readonly string[], unknown][];
    mounts: string[];
    created: string[];
    kernel?: Record<string, unknown>;
  } = {
    exec: [],
    mounts: [],
    created: [],
  };
  const empty = () => new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
  const vm: GuestKernel = {
    exec: async (file, args, options) => {
      calls.exec.push([file, args, options]);
      return { stdout: args.join(' ').includes('--version') ? `${installedVersion}\n` : '', stderr: '', exitCode: 0 };
    },
    spawn: async (file, args, options) => {
      calls.exec.push([file, args, options]);
      return { stdout: empty(), stderr: empty(), ended: new Promise(() => undefined) };
    },
    mount: async (target) => {
      calls.mounts.push(target);
    },
    connect: async () => ({ readable: empty(), writable: new WritableStream() }),
    exited: new Promise(() => undefined),
  };
  const unkernel: UnkernelModule = {
    checkSupport: async () => ({ ok: true, problems: [] }),
    fetchDistro: async (_name, options) => `distro@${options?.cacheDir ?? ''}`,
    bundledKernelUrl: new URL('file:///kernel.wasm'),
    loadKernelModule: async () => 'kernel',
    bundledBoot: () => ({ datadisk: new Uint8Array([1]) }),
    createImageFromKwsparse: async (file) => {
      calls.created.push(file);
    },
    openDisk: async (file) => `disk:${file}`,
    directBackend: () => 'direct',
    policyBackend: () => 'policy',
    nodeFs: (dir) => `fs:${dir}`,
    createKernel: async (options) => {
      calls.kernel = options;
      return vm;
    },
  };
  return { unkernel, calls };
}

describe('runUnkernelGuest', () => {
  const boot = (installedVersion: string, diskExists: boolean) => {
    const fake = fakeUnkernel(installedVersion);
    const forwarded: number[] = [];
    const running = runUnkernelGuest({
      unkernel: fake.unkernel,
      config: CONFIG,
      token: 'secret',
      hostAddresses: [],
      diskExists: async () => diskExists,
      forward: async (port) => {
        forwarded.push(port);
        return { close: async () => undefined };
      },
      log: () => undefined,
    });
    return { ...fake, forwarded, running };
  };

  it('creates the data disk, mounts the token read-only, installs the CLI and forwards the port', async () => {
    const { calls, forwarded, running } = boot('', false);
    await running;
    expect(calls.created).toEqual([CONFIG.dataDisk]);
    expect(calls.kernel).toMatchObject({
      distro: `distro@${CONFIG.cacheDir}`,
      memoryMiB: 2048,
      cpus: 2,
      disks: [`disk:${CONFIG.dataDisk}`],
      net: 'policy',
      mounts: { '/run/po': { fs: { 'auth-token': 'secret' }, readOnly: true } },
    });
    expect(calls.mounts).toEqual([CONFIG.root, CONFIG.sandboxDir, '/home/user/po-host-artifacts']);
    const scripts = calls.exec.map(([, args]) => args.join(' '));
    expect(
      scripts.some(
        (script) =>
          script.includes('npm install --global --prefix /home/user/.local') &&
          script.includes('@agimon-ai/po-cli@1.2.3'),
      ),
    ).toBe(true);
    const server = scripts.find((script) => script.includes('po-server --contained'));
    expect(server).toContain('--auth-token-file /run/po/auth-token');
    expect(server).toContain(`--web ${String(CONFIG.port)}`);
    expect(forwarded).toEqual([CONFIG.port]);
  });

  it('keeps an existing disk and skips the install when the guest already has the version', async () => {
    const { calls, running } = boot('po-server 1.2.3', true);
    await running;
    expect(calls.created).toEqual([]);
    expect(calls.exec.some(([, args]) => args.join(' ').includes('npm install'))).toBe(false);
  });
});
