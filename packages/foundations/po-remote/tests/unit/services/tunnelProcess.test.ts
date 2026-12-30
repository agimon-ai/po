import type { ChildProcess, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TunnelConfig } from '../../../src/exports/remoteContract';
import { PAIRING_PAGE_MARKER } from '../../../src/services/pairingPage';
import {
  createTunnelLauncher,
  findCloudflared,
  reapStaleTunnel,
  remoteOriginFailure,
  resolveTunnelBinary,
  tailscaleDnsName,
  type ProbeResult,
  type TunnelHealthEvent,
  type TunnelProcessOptions,
} from '../../../src/services/tunnelProcess';

const nodePlatform = createNodePlatform();
const hostPath = nodePlatform.path;
const hostProcess = nodePlatform.hostProcess;
const hostDeps = { fs: fsPromises, syncFs: fs, hostProcess };

const origin = 'https://demo.trycloudflare.com';
const dirs: string[] = [];

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  pid = undefined;
  exitCode: number | null = null;
  signalCode: string | null = null;
  signals: string[] = [];

  kill(signal: string): boolean {
    this.signals.push(signal);
    queueMicrotask(() => this.exit(0));
    return true;
  }

  exit(code: number): void {
    if (this.exitCode !== null) return;
    this.exitCode = code;
    this.emit('exit', code);
  }

  ready(quick = true): void {
    if (quick) this.stderr.emit('data', Buffer.from(`https://demo.trycloudflare.com\n`));
    this.stdout.emit('data', Buffer.from('Registered tunnel connection'));
  }
}

function stateDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tunnel-test-'));
  dirs.push(dir);
  return dir;
}

function setup(
  config: TunnelConfig = { kind: 'quick' },
  timing: Pick<TunnelProcessOptions, 'selfTestRetryMs' | 'startTimeoutMs'> = {
    selfTestRetryMs: 0,
    startTimeoutMs: 30,
  },
) {
  const children: FakeChild[] = [];
  const spawnProcess = vi.fn(() => {
    const child = new FakeChild();
    children.push(child);
    queueMicrotask(() => child.ready(config.kind === 'quick'));
    return child as unknown as ChildProcess;
  }) as unknown as typeof spawn;
  const probe = vi.fn(async (url: string): Promise<ProbeResult> =>
    url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER },
  );
  const runCommand = vi.fn(async (_binary: string, args: string[]) => ({
    ok: true,
    stdout: args[1] === 'list' ? 'null' : args[1] === 'token' ? 'owned-token\n' : '',
    stderr: '',
  }));
  const notices: string[] = [];
  const exits: string[] = [];
  const dir = stateDir();
  const launcher = createTunnelLauncher({
    ...hostDeps,
    path: hostPath,
    cloudflaredPath: '/fake/cloudflared',
    stateDir: dir,
    spawnProcess,
    runCommand,
    probe,
    ...timing,
    restartBaseDelayMs: 0,
    onNotice: (message) => notices.push(message),
    onExit: (message) => exits.push(message),
  });
  return { children, spawnProcess, runCommand, probe, notices, exits, dir, launcher, config };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('tunnel launch', () => {
  it('publishes a quick origin only after connection and guarded self-test, then stops once', async () => {
    const test = setup();
    const acceptOrigin = vi.fn();
    const result = await test.launcher({ port: 4912, config: test.config, acceptOrigin });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.publicOrigin).toBe(origin);
    expect(acceptOrigin).toHaveBeenCalledWith(origin);
    expect(test.probe.mock.calls.map(([url]) => url)).toEqual([`${origin}/pair`, `${origin}/api/health`]);
    expect(test.notices).toContain(`tunnel ready at ${origin}`);
    expect(test.spawnProcess).toHaveBeenCalledWith(
      '/fake/cloudflared',
      expect.arrayContaining(['--url', 'http://127.0.0.1:4912']),
      {
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    await Promise.all([result.stop(), result.stop()]);
    expect(test.children[0]?.signals).toEqual(['SIGTERM']);
    expect(fs.existsSync(path.join(test.dir, 'tunnel.pid'))).toBe(false);
  });

  it('reports a stop failure and still removes the process record and token', async () => {
    const test = setup();
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tokenPath = path.join(test.dir, 'tunnel.token');
    const pidPath = path.join(test.dir, 'tunnel.pid');
    fs.writeFileSync(tokenPath, 'secret');
    const remove = fsPromises.rm;
    const rm = vi.spyOn(fsPromises, 'rm');
    rm.mockImplementation(async (target, options) => {
      if (target === pidPath) {
        rm.mockRestore();
        throw new Error('record removal denied');
      }
      return await remove(target, options);
    });
    try {
      await Promise.all([result.stop(), result.stop()]);
      expect(test.notices).toContain('Could not stop tunnel: Error: record removal denied');
      expect(test.children[0]?.signals).toEqual(['SIGTERM']);
      expect(fs.existsSync(pidPath)).toBe(false);
      expect(fs.existsSync(tokenPath)).toBe(false);
      expect(test.exits).toEqual([]);
    } finally {
      rm.mockRestore();
    }
  });

  it('finishes shutdown during recovery without claiming recovery succeeded', async () => {
    const config = { kind: 'named', hostname: 'home.example.com' } as const;
    const test = setup(config, { selfTestRetryMs: 0, startTimeoutMs: 5000 });
    const result = await test.launcher({ port: 4912, config });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    let releaseProbe: (() => void) | undefined;
    const blocked = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    test.probe.mockImplementation(async (url) => {
      await blocked;
      return url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
    });
    test.children[0]?.exit(1);
    await vi.waitFor(() => expect(test.probe).toHaveBeenCalledTimes(3));
    const pidPath = path.join(test.dir, 'tunnel.pid');
    const tokenPath = path.join(test.dir, 'tunnel.token');
    fs.writeFileSync(tokenPath, 'secret');
    try {
      const stopping = result.stop();
      releaseProbe?.();
      await vi.waitFor(() => expect(test.children[1]?.signals).toEqual(['SIGTERM']));
      await stopping;
      expect(test.notices.some((message) => message.includes('named tunnel recovered'))).toBe(false);
      expect(fs.existsSync(pidPath)).toBe(false);
      expect(fs.existsSync(tokenPath)).toBe(false);
      expect(test.exits).toEqual([]);
    } finally {
      releaseProbe?.();
    }
  });

  it.each([
    [200, PAIRING_PAGE_MARKER, 'self_test_failed'],
    [401, 'wrong page', 'self_test_failed'],
    [503, PAIRING_PAGE_MARKER, 'self_test_failed'],
  ] as const)('closes a tunnel whose health or pairing response is unsafe (%s)', async (health, page, failure) => {
    const test = setup();
    test.probe.mockImplementation(async (url) =>
      url.endsWith('/api/health') ? { status: health, body: '' } : { status: 200, body: page },
    );
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result).toMatchObject({ ok: false, failure });
    expect(test.children[0]?.signals).toContain('SIGTERM');
  });

  it('retries edge 530 and network errors before a successful self-test', async () => {
    const test = setup();
    let pairRequests = 0;
    test.probe.mockImplementation(async (url) => {
      if (url.endsWith('/pair')) {
        pairRequests += 1;
        if (pairRequests === 1) throw new Error('temporary DNS failure');
        return { status: pairRequests === 2 ? 530 : 200, body: PAIRING_PAGE_MARKER };
      }
      return { status: pairRequests === 2 ? 530 : 401, body: '' };
    });
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result.ok).toBe(true);
    expect(pairRequests).toBe(3);
    if (result.ok) await result.stop();
  });

  it('names a hostname with no connector instead of calling a persistent 530 unguarded', async () => {
    const test = setup();
    test.probe.mockResolvedValue({ status: 530, body: '' });
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result).toMatchObject({ ok: false, failure: 'self_test_failed' });
    if (!result.ok) {
      expect(result.message).toContain('no connector');
      expect(result.message).not.toContain('unguarded');
    }
    expect(test.children[0]?.signals).toContain('SIGTERM');
  });

  it('waits for delayed DNS within the bounded production startup window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const test = setup({ kind: 'quick' }, {});
      const availableAt = Date.now() + 65_000;
      test.probe.mockImplementation(async (url) => {
        if (Date.now() < availableAt) throw new Error('getaddrinfo ENOTFOUND');
        return url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
      });
      const pending = test.launcher({ port: 4912, config: test.config });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(test.children[0]?.signals).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      const result = await pending;
      expect(result).toMatchObject({ ok: true, publicOrigin: origin });
      expect(test.probe.mock.calls.slice(-2).map(([url]) => url)).toEqual([`${origin}/pair`, `${origin}/api/health`]);
      if (result.ok) await result.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes when DNS never becomes ready within the production startup deadline', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const test = setup({ kind: 'quick' }, {});
      test.probe.mockRejectedValue(new Error('getaddrinfo ENOTFOUND'));
      const pending = test.launcher({ port: 4912, config: test.config });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(test.children[0]?.signals).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await pending).toMatchObject({ ok: false });
      expect(test.children[0]?.signals).toContain('SIGTERM');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns a self-test failure when all probes reject', async () => {
    const test = setup();
    test.probe.mockRejectedValue(new Error('network down'));
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result).toMatchObject({ ok: false, failure: 'self_test_failed' });
    if (!result.ok) expect(result.message).toContain('network down');
  });

  it('cancels before spawn and while waiting for readiness', async () => {
    const test = setup();
    const first = new AbortController();
    first.abort();
    expect(await test.launcher({ port: 4912, config: test.config, signal: first.signal })).toMatchObject({
      ok: false,
      failure: 'exited',
    });
    expect(test.children).toHaveLength(0);
    const waiting = setup();
    (waiting.spawnProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      const child = new FakeChild();
      waiting.children.push(child);
      return child as unknown as ChildProcess;
    });
    const second = new AbortController();
    const pending = waiting.launcher({ port: 4912, config: waiting.config, signal: second.signal });
    second.abort();
    expect(await pending).toMatchObject({ ok: false, failure: 'exited' });
    expect(waiting.children[0]?.signals).toContain('SIGTERM');
  });

  it('times out without readiness and reports the output tail', async () => {
    const test = setup();
    (test.spawnProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      const child = new FakeChild();
      test.children.push(child);
      queueMicrotask(() => child.stderr.emit('data', Buffer.from('still connecting')));
      return child as unknown as ChildProcess;
    });
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result).toMatchObject({ ok: false, failure: 'timeout' });
    if (!result.ok) expect(result.message).toContain('still connecting');
  });

  it('reports a spawn throw, an emitted spawn error, and premature exit', async () => {
    const thrown = setup();
    (thrown.spawnProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      throw new Error('permission denied');
    });
    expect(await thrown.launcher({ port: 4912, config: thrown.config })).toMatchObject({
      ok: false,
      failure: 'spawn_failed',
    });
    const emitted = setup();
    (emitted.spawnProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      const child = new FakeChild();
      emitted.children.push(child);
      queueMicrotask(() => child.emit('error', new Error('exec failed')));
      return child as unknown as ChildProcess;
    });
    expect(await emitted.launcher({ port: 4912, config: emitted.config })).toMatchObject({
      ok: false,
      failure: 'spawn_failed',
    });
    const exited = setup();
    (exited.spawnProcess as ReturnType<typeof vi.fn>).mockImplementationOnce(() => {
      const child = new FakeChild();
      exited.children.push(child);
      queueMicrotask(() => child.exit(7));
      return child as unknown as ChildProcess;
    });
    expect(await exited.launcher({ port: 4912, config: exited.config })).toMatchObject({
      ok: false,
      failure: 'exited',
    });
  });

  it('notifies the host when a ready quick tunnel exits unexpectedly', async () => {
    const test = setup();
    const result = await test.launcher({ port: 4912, config: test.config });
    expect(result.ok).toBe(true);
    test.children[0]?.exit(3);
    await vi.waitFor(() => expect(test.exits[0]).toContain('code 3'));
    if (result.ok) await result.stop();
  });

  it('refuses to launch when the runtime token target cannot be resolved safely', async () => {
    const token = path.join(stateDir(), 'secret');
    fs.writeFileSync(token, 'secret-token');
    const config = { kind: 'named', hostname: 'home.example.com', tokenFile: token } as const;
    const test = setup(config);
    const realpath = vi.spyOn(fsPromises, 'realpath');
    realpath.mockResolvedValueOnce(token).mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    try {
      expect(await test.launcher({ port: 4912, config })).toMatchObject({ ok: false, failure: 'spawn_failed' });
      expect(test.spawnProcess).not.toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
    }
  });

  it('uses a named hostname, copies a token privately, and recovers after exit', async () => {
    const token = path.join(stateDir(), 'secret');
    fs.writeFileSync(token, '  secret-token  ');
    const config = { kind: 'named', hostname: 'home.example.com', tokenFile: token, name: 'home' } as const;
    const test = setup(config);
    const result = await test.launcher({ port: 4912, config });
    expect(result).toMatchObject({ ok: true, publicOrigin: 'https://home.example.com' });
    const runtimeToken = path.join(test.dir, 'tunnel.token');
    expect(fs.readFileSync(runtimeToken, 'utf8')).toBe('secret-token');
    expect(fs.statSync(runtimeToken).mode & 0o777).toBe(0o600);
    expect(test.spawnProcess).toHaveBeenCalledWith(
      '/fake/cloudflared',
      expect.arrayContaining(['--token-file', runtimeToken, 'home']),
      expect.anything(),
    );
    test.children[0]?.exit(1);
    await vi.waitFor(() => expect(test.children).toHaveLength(2));
    await vi.waitFor(() => expect(test.notices.some((message) => message.includes('recovered'))).toBe(true));
    expect(test.exits).toHaveLength(0);
    if (result.ok) await result.stop();
    expect(fs.existsSync(runtimeToken)).toBe(false);
  });

  it('creates, routes and runs its own tunnel when only a hostname is set', async () => {
    const config = { kind: 'named', hostname: 'home.example.com' } as const;
    const test = setup(config);
    const result = await test.launcher({ port: 4912, config });
    expect(result).toMatchObject({ ok: true, publicOrigin: 'https://home.example.com' });
    expect(test.runCommand.mock.calls.map(([, args]) => args.join(' '))).toEqual([
      'tunnel list --name home.example.com --output json',
      'tunnel create home.example.com',
      'tunnel route dns --overwrite-dns home.example.com home.example.com',
      'tunnel token home.example.com',
    ]);
    const runtimeToken = path.join(test.dir, 'tunnel.token');
    expect(fs.readFileSync(runtimeToken, 'utf8')).toBe('owned-token');
    expect(test.spawnProcess).toHaveBeenCalledWith(
      '/fake/cloudflared',
      expect.arrayContaining(['run', '--token-file', runtimeToken]),
      expect.anything(),
    );
    if (result.ok) await result.stop();
  });

  it('asks for cloudflared login when it has no Cloudflare certificate', async () => {
    const config = { kind: 'named', hostname: 'home.example.com' } as const;
    const test = setup(config);
    test.runCommand.mockResolvedValue({
      ok: false,
      stdout: '',
      stderr: 'Cannot determine default origin certificate path',
    });
    const result = await test.launcher({ port: 4912, config });
    expect(result).toMatchObject({ ok: false, failure: 'spawn_failed' });
    if (!result.ok) expect(result.message).toContain('cloudflared tunnel login');
    expect(test.spawnProcess).not.toHaveBeenCalled();
  });
  it('exhausts three named restart attempts after repeated launch failures', async () => {
    const config = { kind: 'named', hostname: 'home.example.com' } as const;
    const test = setup(config);
    const result = await test.launcher({ port: 4912, config });
    expect(result.ok).toBe(true);
    (test.spawnProcess as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('offline');
    });
    test.children[0]?.exit(1);
    await vi.waitFor(() => expect(test.exits).toHaveLength(1));
    expect(test.exits[0]).toContain('after 3 attempts');
    expect(test.children).toHaveLength(1);
    if (result.ok) await result.stop();
  });
});

describe('stale tunnel cleanup', () => {
  it('removes a token when no pid record remains and ignores malformed records', () => {
    const dir = stateDir();
    const notice = vi.fn();
    fs.writeFileSync(path.join(dir, 'tunnel.token'), 'secret');
    reapStaleTunnel(hostPath, dir, notice, hostDeps);
    expect(fs.existsSync(path.join(dir, 'tunnel.token'))).toBe(false);
    fs.writeFileSync(path.join(dir, 'tunnel.pid'), 'invalid json');
    reapStaleTunnel(hostPath, dir, notice, hostDeps);
    expect(fs.existsSync(path.join(dir, 'tunnel.pid'))).toBe(true);
    expect(notice).not.toHaveBeenCalled();
  });

  it('does not reap a tunnel whose owner still lives', () => {
    const dir = stateDir();
    fs.writeFileSync(
      path.join(dir, 'tunnel.pid'),
      JSON.stringify({ pid: 22, ownerPid: process.pid, startedAt: Date.now() }),
    );
    reapStaleTunnel(hostPath, dir, vi.fn(), hostDeps);
    expect(fs.existsSync(path.join(dir, 'tunnel.pid'))).toBe(true);
  });

  it('clears records owned by a dead process without killing an invalid or old pid', () => {
    const dir = stateDir();
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
      throw new Error(`unexpected kill ${String(pid)}`);
    });
    try {
      for (const record of [
        { pid: -1, ownerPid: 999_999, startedAt: Date.now() },
        { pid: 22, ownerPid: 999_999, startedAt: 0 },
      ]) {
        fs.writeFileSync(path.join(dir, 'tunnel.pid'), JSON.stringify(record));
        fs.writeFileSync(path.join(dir, 'tunnel.token'), 'secret');
        reapStaleTunnel(hostPath, dir, vi.fn(), hostDeps);
        expect(fs.existsSync(path.join(dir, 'tunnel.pid'))).toBe(false);
        expect(fs.existsSync(path.join(dir, 'tunnel.token'))).toBe(false);
      }
      expect(kill).toHaveBeenCalledTimes(2);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('binary discovery', () => {
  it('uses the injected Windows separator, drive paths and executable suffix', async () => {
    const windows = { ...hostPath, sep: path.win32.sep, join: path.win32.join };
    const access = vi.spyOn(fsPromises, 'access').mockResolvedValue(undefined);
    try {
      expect(await findCloudflared(windows, { PATH: ';C:\\Program Files\\bin;D:\\tools' }, fsPromises)).toBe(
        path.win32.join('C:\\Program Files\\bin', 'cloudflared.exe'),
      );
    } finally {
      access.mockRestore();
    }
  });

  it('does not discover an unadmitted tunnel binary from the process', async () => {
    vi.stubEnv('PO_TAILCAT', '/ambient');
    try {
      expect(await resolveTunnelBinary(hostPath, 'tailcat', {}, {}, fsPromises)).toBeUndefined();
      expect(await resolveTunnelBinary(hostPath, 'tailcat', {}, { PO_TAILCAT: '/admitted' }, fsPromises)).toBe(
        '/admitted',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('skips empty and non-executable PATH entries and finds an executable', async () => {
    const dir = stateDir();
    const other = stateDir();
    fs.writeFileSync(path.join(dir, 'cloudflared'), '');
    fs.writeFileSync(path.join(other, 'cloudflared'), '');
    fs.chmodSync(path.join(other, 'cloudflared'), 0o700);
    expect(await findCloudflared(hostPath, { PATH: ['', dir, other].join(path.delimiter) }, fsPromises)).toBe(
      path.join(other, 'cloudflared'),
    );
    expect(await findCloudflared(hostPath, { PATH: dir }, fsPromises)).toBeUndefined();
  });

  it('prefers an explicit path, then the env var, then PATH, treating empty values as unset', async () => {
    const dir = stateDir();
    fs.writeFileSync(path.join(dir, 'tailcat'), '');
    fs.chmodSync(path.join(dir, 'tailcat'), 0o700);
    const onPath = path.join(dir, 'tailcat');
    expect(
      await resolveTunnelBinary(
        hostPath,
        'tailcat',
        { tailcatPath: '/explicit' },
        { PO_TAILCAT: '/env', PATH: dir },
        fsPromises,
      ),
    ).toBe('/explicit');
    expect(
      await resolveTunnelBinary(
        hostPath,
        'tailcat',
        { tailcatPath: '' },
        { PO_TAILCAT: '/env', PATH: dir },
        fsPromises,
      ),
    ).toBe('/env');
    expect(await resolveTunnelBinary(hostPath, 'tailcat', {}, { PO_TAILCAT: '', PATH: dir }, fsPromises)).toBe(onPath);
    expect(await resolveTunnelBinary(hostPath, 'cloudflared', {}, { PATH: dir }, fsPromises)).toBeUndefined();
  });
});

describe('Tailscale', () => {
  it('reads Self.DNSName from tailscale status --json without the root dot', () => {
    const status = JSON.stringify({
      BackendState: 'Running',
      Self: { HostName: 'laptop', DNSName: 'laptop.example-tailnet.ts.net.', TailscaleIPs: ['100.64.0.1'] },
      Peer: {},
    });
    expect(tailscaleDnsName(status)).toBe('laptop.example-tailnet.ts.net');
    expect(tailscaleDnsName(JSON.stringify({ BackendState: 'NeedsLogin', Self: { DNSName: '' } }))).toBeUndefined();
    expect(tailscaleDnsName('not json')).toBeUndefined();
  });

  it('passes an origin only when pairing answers and health refuses', () => {
    const pair = { status: 200, body: PAIRING_PAGE_MARKER };
    expect(remoteOriginFailure({ pair, health: { status: 401, body: '' } })).toBeUndefined();
    expect(remoteOriginFailure({ pair, health: { status: 200, body: '' } })).toContain('/api/health answered 200');
    expect(remoteOriginFailure({ pair: { status: 200, body: '' }, health: { status: 401, body: '' } })).toContain(
      'pairing page answered 200',
    );
  });
});

describe('Tailcat', () => {
  const address = `tc${'A1b2'.repeat(12)}`;
  const nodeKey = `nodekey:${'ab'.repeat(32)}`;

  function tailcatSetup(serveOutput: string) {
    const children: FakeChild[] = [];
    const spawnProcess = vi.fn((_binary: string, args: string[]) => {
      const child = new FakeChild();
      children.push(child);
      if (args[0] === 'genkey') {
        const keyFile = args.find((arg) => arg.startsWith('--key='))!.slice('--key='.length);
        fs.writeFileSync(keyFile, '{}');
        queueMicrotask(() => child.exit(0));
      } else {
        queueMicrotask(() => {
          child.stderr.emit('data', Buffer.from(`# serving at ${address}\n`));
          child.stdout.emit('data', Buffer.from(serveOutput));
        });
      }
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const probe = vi.fn();
    const notices: string[] = [];
    const dir = stateDir();
    const launcher = createTunnelLauncher({
      ...hostDeps,
      path: hostPath,
      tailcatPath: '/fake/tailcat',
      stateDir: dir,
      spawnProcess,
      probe,
      startTimeoutMs: 30,
      restartBaseDelayMs: 0,
      onNotice: (message) => notices.push(message),
    });
    return { children, spawnProcess, probe, notices, dir, launcher };
  }

  it('serves one gateway port to the allowlist and reads the address from stdout, never logging it', async () => {
    const test = tailcatSetup(`${JSON.stringify({ listenAddr: address })}\n`);
    const result = await test.launcher({ port: 4912, config: { kind: 'tailcat' }, allow: [nodeKey] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.publicOrigin).toBe(address);
    // No outside self-test: the listener admits only allowlisted keys.
    expect(test.probe).not.toHaveBeenCalled();
    const calls = (test.spawnProcess as unknown as ReturnType<typeof vi.fn>).mock.calls as [string, string[]][];
    expect(calls[0]?.[1]).toEqual(expect.arrayContaining(['genkey', '--fixed-region']));
    expect(calls[1]?.[1]).toEqual(expect.arrayContaining(['serve', `--allow=${nodeKey}`, '80:127.0.0.1:4912']));
    const pid = await vi.waitFor(() => fs.readFileSync(path.join(test.dir, 'tunnel.pid'), 'utf8'));
    expect(pid).not.toContain('tc');
    await result.stop();
    expect(test.notices.join('\n')).not.toContain(address);
  });

  it('creates the server key only once', async () => {
    const test = tailcatSetup(`${JSON.stringify({ listenAddr: address })}\n`);
    for (let run = 0; run < 2; run += 1) {
      const result = await test.launcher({ port: 4912, config: { kind: 'tailcat' }, allow: [] });
      if (result.ok) await result.stop();
    }
    const calls = (test.spawnProcess as unknown as ReturnType<typeof vi.fn>).mock.calls as [string, string[]][];
    expect(calls.filter(([, args]) => args[0] === 'genkey')).toHaveLength(1);
  });

  it('redacts the address from a startup failure', async () => {
    const test = tailcatSetup('not json\n');
    const result = await test.launcher({ port: 4912, config: { kind: 'tailcat' }, allow: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure).toBe('timeout');
    expect(result.message).toContain('tc[redacted]');
    expect(result.message).not.toContain(address);
  });
});

describe('opt-in named Cloudflare silent tunnel loss monitoring', () => {
  function createFakeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { runAt: number; callback: () => void }>();
    const timer = (callback: () => void, delayMs = 0) => {
      const id = nextId++;
      timers.set(id, { runAt: now + Math.max(0, delayMs), callback });
      return () => {
        timers.delete(id);
      };
    };
    const flushMicrotasks = async (): Promise<void> => {
      for (let i = 0; i < 6; i += 1) await Promise.resolve();
    };
    const advanceBy = async (ms: number): Promise<void> => {
      const target = now + ms;
      while (true) {
        let nextEntry: [number, { runAt: number; callback: () => void }] | undefined;
        for (const entry of timers.entries()) {
          if (entry[1].runAt <= target && (nextEntry === undefined || entry[1].runAt < nextEntry[1].runAt)) {
            nextEntry = entry;
          }
        }
        if (nextEntry === undefined) break;
        const [id, item] = nextEntry;
        timers.delete(id);
        now = item.runAt;
        item.callback();
        await flushMicrotasks();
      }
      now = target;
      await flushMicrotasks();
    };
    return {
      get now() {
        return now;
      },
      get pendingCount() {
        return timers.size;
      },
      timer,
      advanceBy,
    };
  }

  function namedSetup(options: {
    monitorEnabled?: boolean;
    probeImpl?: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  }) {
    const clock = createFakeClock();
    const children: FakeChild[] = [];
    const notices: string[] = [];
    const exits: string[] = [];
    const healthEvents: TunnelHealthEvent[] = [];
    const runCommand = vi.fn();
    const spawnProcess = vi.fn(() => {
      const child = new FakeChild();
      children.push(child);
      queueMicrotask(() => child.ready(false));
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const healthyResponse = (url: string): ProbeResult =>
      url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
    const probe = vi.fn(async (url: string, signal: AbortSignal): Promise<ProbeResult> => {
      if (options.probeImpl !== undefined) return await options.probeImpl(url, signal);
      return healthyResponse(url);
    });
    const dir = stateDir();
    const launcher = createTunnelLauncher({
      ...hostDeps,
      path: hostPath,
      cloudflaredPath: '/fake/cloudflared',
      stateDir: dir,
      spawnProcess,
      runCommand,
      probe,
      selfTestRetryMs: 0,
      startTimeoutMs: 500,
      restartBaseDelayMs: 0,
      onNotice: (message) => notices.push(message),
      onExit: (message) => exits.push(message),
      ...(options.monitorEnabled === undefined
        ? {}
        : {
            namedTunnelMonitor: {
              enabled: options.monitorEnabled,
              onHealthChange: (event) => healthEvents.push(event),
              timer: clock.timer,
            },
          }),
    });
    return {
      clock,
      children,
      notices,
      exits,
      healthEvents,
      runCommand,
      spawnProcess,
      probe,
      launcher,
      healthyResponse,
    };
  }

  const namedConfig: TunnelConfig = { kind: 'named', hostname: 'staging.example.test', name: 'po-staging' };

  it('keeps monitoring off by default and schedules no post-startup probes', async () => {
    const test = namedSetup({});
    const started = await test.launcher({ port: 4912, config: namedConfig });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const startupProbes = test.probe.mock.calls.length;
    expect(test.clock.pendingCount).toBe(0);
    await test.clock.advanceBy(120_000);
    expect(test.probe.mock.calls.length).toBe(startupProbes);
    await started.stop();
  });

  it('detects silent tunnel loss within 105 seconds, clears on recovery, and never restarts or writes DNS', async () => {
    let mode: 'healthy' | 'hung' | 'transport_error' = 'healthy';
    const test = namedSetup({
      monitorEnabled: true,
      probeImpl: async (url, signal) => {
        if (mode === 'healthy') {
          return url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
        }
        if (mode === 'transport_error') {
          throw new Error('ECONNRESET secret-token-should-not-leak');
        }
        return await new Promise<ProbeResult>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
      },
    });
    const started = await test.launcher({ port: 4912, config: namedConfig });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.publicOrigin).toBe('https://staging.example.test');
    const startupSpawns = vi.mocked(test.spawnProcess).mock.calls.length;

    // Simulate a silent connector hang where probes time out at the 5s combined deadline.
    mode = 'hung';
    // 1st check at 30s -> times out at 35s (failure 1)
    await test.clock.advanceBy(35_000);
    expect(test.healthEvents).toEqual([]);
    // 2nd check at 65s -> times out at 70s (failure 2)
    await test.clock.advanceBy(35_000);
    expect(test.healthEvents).toEqual([]);
    // 3rd check at 100s -> times out at 105s (failure 3 -> degraded!)
    await test.clock.advanceBy(35_000);
    expect(test.clock.now).toBe(105_000);
    expect(test.healthEvents).toEqual([{ status: 'degraded', reason: 'probe_timeout', consecutiveFailures: 3 }]);

    // No restart, no DNS writes, no onExit, no URL rotation.
    expect(vi.mocked(test.spawnProcess).mock.calls.length).toBe(startupSpawns);
    expect(test.runCommand).not.toHaveBeenCalled();
    expect(test.exits).toEqual([]);

    // Staying broken emits no duplicate degraded transitions.
    mode = 'transport_error';
    await test.clock.advanceBy(30_000);
    expect(test.healthEvents).toHaveLength(1);
    expect(test.notices.join('\n')).not.toContain('secret-token-should-not-leak');

    // A single valid probe clears degraded back to healthy.
    mode = 'healthy';
    await test.clock.advanceBy(30_000);
    expect(test.healthEvents).toEqual([
      { status: 'degraded', reason: 'probe_timeout', consecutiveFailures: 3 },
      { status: 'healthy', reason: 'origin_probe_ok', consecutiveFailures: 0 },
    ]);

    await started.stop();
    expect(test.clock.pendingCount).toBe(0);
  });

  it('flags unexpected public access on /api/health immediately and separately from transport degradation', async () => {
    let healthStatus = 401;
    const test = namedSetup({
      monitorEnabled: true,
      probeImpl: async (url) =>
        url.endsWith('/api/health') ? { status: healthStatus, body: 'ok' } : { status: 200, body: PAIRING_PAGE_MARKER },
    });
    const started = await test.launcher({ port: 4912, config: namedConfig });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    healthStatus = 200;
    await test.clock.advanceBy(30_000);
    expect(test.healthEvents).toEqual([
      { status: 'unexpected_public_access', reason: 'health_unauthenticated_response', consecutiveFailures: 0 },
    ]);
    expect(test.spawnProcess).toHaveBeenCalledTimes(1);
    expect(test.exits).toEqual([]);

    await started.stop();
  });

  it('cancels in-flight monitoring on disable and resets cleanly on child replacement', async () => {
    let activeProbes = 0;
    let maxConcurrentProbes = 0;
    let holdNextProbe = false;
    let abortedCount = 0;
    const test = namedSetup({
      monitorEnabled: true,
      probeImpl: async (url, signal) => {
        activeProbes += 1;
        maxConcurrentProbes = Math.max(maxConcurrentProbes, activeProbes);
        try {
          if (holdNextProbe) {
            return await new Promise<ProbeResult>((_resolve, reject) => {
              signal.addEventListener(
                'abort',
                () => {
                  abortedCount += 1;
                  reject(new Error('aborted'));
                },
                { once: true },
              );
            });
          }
          return url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER };
        } finally {
          activeProbes -= 1;
        }
      },
    });
    const started = await test.launcher({ port: 4912, config: namedConfig });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    // Start a hung monitor probe, then simulate connector exit -> replacement cancels the old probe.
    holdNextProbe = true;
    await test.clock.advanceBy(30_000);
    expect(maxConcurrentProbes).toBe(1);
    holdNextProbe = false;
    test.children[0]!.exit(1);
    await vi.waitFor(() => expect(test.children.length).toBe(2));
    expect(abortedCount).toBe(1);

    // Stop cancels any further monitoring.
    holdNextProbe = true;
    await test.clock.advanceBy(30_000);
    await started.stop();
    expect(abortedCount).toBe(2);
    expect(test.clock.pendingCount).toBe(0);
  });

  it('leaves quick tunnels unmonitored even when namedTunnelMonitor is enabled', async () => {
    const clock = createFakeClock();
    const spawnProcess = vi.fn(() => {
      const child = new FakeChild();
      queueMicrotask(() => child.ready(true));
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;
    const probe = vi.fn(async (url: string) =>
      url.endsWith('/api/health') ? { status: 401, body: '' } : { status: 200, body: PAIRING_PAGE_MARKER },
    );
    const launcher = createTunnelLauncher({
      ...hostDeps,
      path: hostPath,
      cloudflaredPath: '/fake/cloudflared',
      stateDir: stateDir(),
      spawnProcess,
      probe,
      selfTestRetryMs: 0,
      startTimeoutMs: 500,
      namedTunnelMonitor: {
        enabled: true,
        timer: clock.timer,
      },
    });
    const started = await launcher({ port: 4912, config: { kind: 'quick' } });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    const startupProbes = probe.mock.calls.length;
    expect(clock.pendingCount).toBe(0);
    await clock.advanceBy(120_000);
    expect(probe.mock.calls.length).toBe(startupProbes);
    await started.stop();
  });
});
