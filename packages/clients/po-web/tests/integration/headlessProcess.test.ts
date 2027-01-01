import { channel } from 'node:diagnostics_channel';
import fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  nextRestart,
  reclaimAbandonedTokenDirs,
  startHeadless,
  type HeadlessHealthSnapshot,
  type HeadlessProcessHost,
} from '../../src/adapters/headlessProcess';
import { createNodeHeadlessProcessHost } from '../../src/bin/headlessProcessHost';

const headlessHost = createNodeHeadlessProcessHost();

const FAKE_HEADLESS = `
import fs from 'node:fs';
import { createServer } from 'node:http';
import { getHeapStatistics } from 'node:v8';

const tokenFile = process.argv[process.argv.indexOf('--auth-token-file') + 1];
const port = Number.parseInt(process.argv[process.argv.indexOf('--web') + 1], 10);
const token = fs.readFileSync(tokenFile, 'utf8');
if (process.env.FAKE_IGNORE_TERM) process.on('SIGTERM', () => {});
let healthChecks = 0;
createServer((request, response) => {
  if (request.url === '/api/health') {
    if (healthChecks > 0 && process.env.FAKE_HEALTH_DELAY_MS) {
      setTimeout(() => response.end(JSON.stringify({ ok: true, role: 'hub' })), Number(process.env.FAKE_HEALTH_DELAY_MS));
      return;
    }
    healthChecks++;
    if (process.env.FAKE_HEALTH_LOG) fs.writeFileSync(process.env.FAKE_HEALTH_LOG, String(healthChecks));
    if (process.env.FAKE_FREEZE_HEALTH_FILE && fs.existsSync(process.env.FAKE_FREEZE_HEALTH_FILE)) return;
    if (process.env.FAKE_HEALTH_EXIT) process.exit(7);
    const gatedByFile = process.env.FAKE_READY_FILE && fs.existsSync(process.env.FAKE_READY_FILE + '.gate');
    const ready = gatedByFile
      ? fs.existsSync(process.env.FAKE_READY_FILE)
      : healthChecks > Number(process.env.FAKE_HEALTH_FAILURES ?? 0);
    response.writeHead(ready ? 200 : 503, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: ready, role: 'hub', protocol: 1, sessions: 0 }));
    return;
  }
  if (request.url?.startsWith('/exit/')) {
    response.end();
    process.exit(Number(request.url.slice('/exit/'.length)));
  }
  if (request.url === '/heap') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ execArgv: process.execArgv, heapSizeLimit: getHeapStatistics().heap_size_limit, nodeOptions: process.env.NODE_OPTIONS }));
    return;
  }
  if (request.url === '/environment') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      name: process.env.PO_ENVIRONMENT,
      home: process.env.PO_HOME,
      agent: process.env.PI_CODING_AGENT_DIR,
      root: process.env.PO_CHECKOUT_ROOT,
      packages: process.env.PO_CHECKOUT_PACKAGES,
      config: fs.readFileSync(process.env.PO_HOME + '/config.yaml', 'utf8'),
    }));
    return;
  }
  if (request.url === '/pid') {
    response.end(String(process.pid));
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ connected: process.connected, token, supervised: process.env.PO_SERVER_SUPERVISED }));
}).listen(port, '127.0.0.1');
`;

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address();
  const port = typeof address === 'object' && address !== null ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('startHeadless', () => {
  const directories: string[] = [];
  const servers: Server[] = [];
  const notices: string[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
    for (const directory of directories.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
    notices.length = 0;
  });

  function scratch(): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-process-'));
    directories.push(directory);
    return directory;
  }

  it('starts the configured headless entry and hands its token to the proxy', async () => {
    const directory = scratch();
    const entry = path.join(directory, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const port = await freePort();

    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(port)}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry },
      onNotice: (message) => notices.push(message),
    });

    expect(headless).toBeDefined();
    const answer = await fetch(`http://127.0.0.1:${String(port)}/api/anything`);
    expect(await answer.json()).toEqual({ connected: true, token: headless?.token, supervised: '1' });
    expect(notices).toContain(`headless server on http://127.0.0.1:${String(port)}`);

    await headless?.close();
    await expect(fetch(`http://127.0.0.1:${String(port)}/api/anything`)).rejects.toThrow();
  });

  it('defaults a real child to about 10 GB while preserving unrelated NODE_OPTIONS', async () => {
    const entry = path.join(scratch(), 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const port = await freePort();
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(port)}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry, NODE_OPTIONS: '--trace-warnings' },
      onNotice: (message) => notices.push(message),
    });
    try {
      const report = (await (await fetch(`${headless.url}/heap`)).json()) as {
        execArgv: string[];
        heapSizeLimit: number;
        nodeOptions: string;
      };
      expect(report.execArgv).toEqual(['--max-old-space-size=10240']);
      expect(report.heapSizeLimit / 1024 ** 3).toBeGreaterThanOrEqual(10);
      expect(report.heapSizeLimit / 1024 ** 3).toBeLessThan(11);
      expect(report.nodeOptions).toBe('--trace-warnings');
    } finally {
      await headless.close();
    }
  });

  it('starts its own authenticated child when the default endpoint already answers', async () => {
    const entry = path.join(scratch(), 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const existing = createServer((_request, response) => response.end('ok'));
    servers.push(existing);
    await new Promise<void>((resolve) => existing.listen(0, '127.0.0.1', resolve));
    const address = existing.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;

    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(port)}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry },
      onNotice: (message) => notices.push(message),
    });

    expect(headless).toBeDefined();
    try {
      expect(headless?.url).not.toBe(`http://127.0.0.1:${String(port)}`);
      const answer = await fetch(`${headless!.url}/api/anything`);
      expect(await answer.json()).toEqual({ connected: true, token: headless?.token, supervised: '1' });
    } finally {
      await headless?.close();
    }
    expect(await (await fetch(`http://127.0.0.1:${String(port)}`)).text()).toBe('ok');
  });

  it('refuses to change a required headless port when it is occupied', async () => {
    const existing = createServer((_request, response) => response.end('existing'));
    servers.push(existing);
    await new Promise<void>((resolve) => existing.listen(0, '127.0.0.1', resolve));
    const address = existing.address();
    if (address === null || typeof address === 'string') throw new Error('Missing fixture port');
    const url = `http://127.0.0.1:${String(address.port)}`;
    await expect(
      startHeadless({ host: headlessHost, url, requirePort: true, environment: {}, onNotice: () => undefined }),
    ).rejects.toThrow('is occupied');
    expect(await (await fetch(url)).text()).toBe('existing');
  });

  it('waits for a healthy headless response before returning', async () => {
    const directory = scratch();
    const entry = path.join(directory, 'fake-server.mjs');
    const healthLog = path.join(directory, 'health-checks');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const port = await freePort();
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(port)}`,
      environment: {
        ...process.env,
        PO_SERVER_COMMAND: entry,
        FAKE_HEALTH_FAILURES: '1',
        FAKE_HEALTH_LOG: healthLog,
      },
      onNotice: (message) => notices.push(message),
    });
    try {
      expect(fs.readFileSync(healthLog, 'utf8')).toBe('2');
    } finally {
      await headless.close();
    }
  });

  it('rejects when the child exits before becoming healthy', async () => {
    const entry = path.join(scratch(), 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const port = await freePort();
    await expect(
      startHeadless({
        host: headlessHost,
        url: `http://127.0.0.1:${String(port)}`,
        environment: { ...process.env, PO_SERVER_COMMAND: entry, FAKE_HEALTH_EXIT: '1' },
        onNotice: (message) => notices.push(message),
      }),
    ).rejects.toMatchObject({
      message: expect.stringMatching(/exited before it was ready/),
      cause: expect.any(TypeError),
    });
  });

  it('rejects when the headless entry cannot start', async () => {
    const port = await freePort();
    await expect(
      startHeadless({
        host: headlessHost,
        url: `http://127.0.0.1:${String(port)}`,
        environment: { ...process.env, PO_SERVER_COMMAND: path.join(scratch(), 'missing.mjs') },
        onNotice: (message) => notices.push(message),
      }),
    ).rejects.toThrow(/exited before it was ready/);
  });
});

const FAST_RESTART = { backoffMs: [20, 40], crashLoopLimit: 2, crashLoopWindowMs: 60_000 };

async function pidOf(url: string): Promise<number> {
  return Number(await (await fetch(`${url}/pid`)).text());
}

async function eventually<T>(probe: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastProbeError: unknown;
  for (;;) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch (error) {
      lastProbeError = error;
    }
    if (Date.now() >= deadline) throw new Error('condition not reached', { cause: lastProbeError });
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe('headless supervision', () => {
  it('preserves the probe failure when the retry deadline expires', async () => {
    const failure = new Error('probe failed');
    await expect(eventually(() => Promise.reject(failure), 0)).rejects.toMatchObject({
      message: 'condition not reached',
      cause: failure,
    });
  });

  const directories: string[] = [];
  const notices: string[] = [];

  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { force: true, recursive: true });
    notices.length = 0;
  });

  async function supervised(environment: NodeJS.ProcessEnv = {}, backoffMs = FAST_RESTART.backoffMs) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-supervise-'));
    directories.push(directory);
    const entry = path.join(directory, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const port = await freePort();
    return startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(port)}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry, ...environment },
      onNotice: (message) => notices.push(message),
      restart: { ...FAST_RESTART, backoffMs },
    });
  }

  it('restarts a recycled server on the same port with the same token', async () => {
    const headless = await supervised();
    const ready = vi.fn();
    const unsubscribe = headless.onReady(ready);
    try {
      const first = await pidOf(headless.url);
      await fetch(`${headless.url}/exit/75`).catch(() => undefined);
      const second = await eventually(async () => {
        const pid = await pidOf(headless.url);
        return pid !== first ? pid : undefined;
      });
      expect(second).not.toBe(first);
      const answer = await fetch(`${headless.url}/api/anything`);
      expect(await answer.json()).toEqual({ connected: true, token: headless.token, supervised: '1' });
      expect(notices).toContain('headless server recycled; restarting it');
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce());
      unsubscribe();
      await fetch(`${headless.url}/exit/75`).catch(() => undefined);
      await eventually(async () => {
        const pid = await pidOf(headless.url);
        return pid !== second ? pid : undefined;
      });
      await vi.waitFor(() =>
        expect(notices.filter((notice) => notice === `headless server on ${headless.url}`)).toHaveLength(3),
      );
      expect(ready).toHaveBeenCalledOnce();
    } finally {
      await headless.close();
    }
  });

  it('keeps concurrent named homes and checkout pins through recycling', async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'headless-environments-')));
    directories.push(root);
    const contexts = ['dev', 'test'].map((name) => {
      const home = path.join(root, '.po', name);
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, 'config.yaml'), `web:\n  port: ${name === 'dev' ? 7633 : 7733}\n`);
      return {
        name,
        home,
        agent: path.join(home, 'agent'),
        root,
        packages: JSON.stringify({ '@agimon-ai/po-feature': path.join(root, 'feature') }),
      };
    });
    const children: Awaited<ReturnType<typeof supervised>>[] = [];
    try {
      for (const context of contexts) {
        children.push(
          await supervised({
            PO_ENVIRONMENT: context.name,
            PO_HOME: context.home,
            PI_CODING_AGENT_DIR: context.agent,
            PO_CHECKOUT_ROOT: context.root,
            PO_CHECKOUT_PACKAGES: context.packages,
          }),
        );
      }
      for (const [index, child] of children.entries()) {
        const context = contexts[index]!;
        const before = await (await fetch(`${child.url}/environment`)).json();
        expect(before).toEqual({ ...context, config: fs.readFileSync(path.join(context.home, 'config.yaml'), 'utf8') });
        fs.writeFileSync(path.join(context.home, 'config.yaml'), 'server:\n  watchPackages: true\n');
        const pid = await pidOf(child.url);
        await fetch(`${child.url}/exit/75`).catch(() => undefined);
        await eventually(async () => ((await pidOf(child.url)) !== pid ? true : undefined));
        expect(await (await fetch(`${child.url}/environment`)).json()).toEqual({
          ...context,
          config: 'server:\n  watchPackages: true\n',
        });
      }
      expect(children[0]!.url).not.toBe(children[1]!.url);
    } finally {
      await Promise.all(children.map((child) => child.close()));
    }
  });

  it('restarts a server killed with SIGKILL', async () => {
    const headless = await supervised();
    try {
      const first = await pidOf(headless.url);
      process.kill(first, 'SIGKILL');
      const second = await eventually(async () => {
        const pid = await pidOf(headless.url);
        return pid !== first ? pid : undefined;
      });
      expect(second).not.toBe(first);
    } finally {
      await headless.close();
    }
  });

  it('does not restart after a deliberate stop', async () => {
    const headless = await supervised();
    await headless.close();
    await new Promise((resolve) => setTimeout(resolve, 200));
    await expect(fetch(`${headless.url}/pid`)).rejects.toThrow();
    expect(notices.some((notice) => notice.includes('restarting'))).toBe(false);
  });

  it('kills its own child when TERM is ignored and does not restart it', { timeout: 35_000 }, async () => {
    const headless = await supervised({ FAKE_IGNORE_TERM: '1' });
    const pid = await pidOf(headless.url);
    try {
      await headless.close();
      expect(() => process.kill(pid, 0)).toThrow();
      expect(notices.filter((line) => line.includes('escalation=SIGKILL'))).toHaveLength(1);
      expect(notices.some((notice) => notice.includes('restarting'))).toBe(false);
    } finally {
      await headless.close();
    }
  });

  it('closes an already exited child and cancels its pending restart', async () => {
    const headless = await supervised({}, [10_000]);
    try {
      await fetch(`${headless.url}/exit/7`).catch(() => undefined);
      await vi.waitFor(() => expect(notices.some((notice) => notice.includes('restarting'))).toBe(true));
      await headless.close();
      await expect(fetch(`${headless.url}/pid`)).rejects.toThrow();
    } finally {
      await headless.close();
    }
  });

  it('shares one close operation across concurrent and repeated calls', async () => {
    const headless = await supervised();
    const first = headless.close();
    expect(headless.close()).toBe(first);
    await first;
    expect(headless.close()).toBe(first);
    await headless.close();
  });

  it('stops restarting a crash loop', async () => {
    const headless = await supervised();
    try {
      for (let crash = 0; crash < 3; crash++) {
        const pid = await eventually(() => pidOf(headless.url));
        process.kill(pid, 'SIGKILL');
        await vi.waitFor(() => expect(headlessHost.isProcessAlive(pid)).toBe(false));
      }
      await eventually(async () => (notices.some((notice) => notice.includes('not restarting')) ? true : undefined));
      expect(headless.health().state).toBe('Degraded');
      expect(headless.health().reason).toContain('keeps exiting');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await expect(fetch(`${headless.url}/pid`)).rejects.toThrow();
    } finally {
      await headless.close();
    }
  });

  it('terminates and restarts a hung replacement past its finite readiness deadline', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-finite-ready-'));
    directories.push(dir);
    const readyFile = path.join(dir, 'ready');
    const healthLog = path.join(dir, 'health-checks');
    const spawnedPids: number[] = [];
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(await freePort())}`,
      environment: {
        ...process.env,
        PO_SERVER_COMMAND: entry,
        FAKE_READY_FILE: readyFile,
        FAKE_HEALTH_LOG: healthLog,
      },
      onNotice: (message) => notices.push(message),
      restart: FAST_RESTART,
      replacementReadyTimeoutMs: 400,
      onSpawn: (child) => {
        if (child.pid !== undefined) spawnedPids.push(child.pid);
      },
    });
    const ready = vi.fn();
    headless.onReady(ready);
    try {
      // Gate replacement children so the first replacement hangs returning 503 past its deadline.
      fs.writeFileSync(`${readyFile}.gate`, '1');
      await fetch(`${headless.url}/exit/75`).catch(() => undefined);
      await vi.waitFor(() => expect(spawnedPids.length).toBeGreaterThanOrEqual(3), { timeout: 5_000 });
      expect(notices.some((notice) => notice.includes('headless restart failed'))).toBe(true);

      // Now unblock readiness; a subsequent replacement becomes healthy within the finite deadline.
      fs.writeFileSync(readyFile, '1');
      await vi.waitFor(() => expect(ready).toHaveBeenCalled(), { timeout: 5_000 });
      expect(headless.health().state).toBe('Ready');
    } finally {
      await headless.close();
    }
  });

  it('skips the optional TOS syscall only for live worker connections', async () => {
    const server = createServer((_request, response) => response.end('ok'));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing TCP address');
    const url = 'http://127.0.0.1:' + address.port;
    const lifetime = new AbortController();
    const connected = channel('undici:client:connected');
    const setTos = vi.fn();
    const instrument = (message: unknown) => {
      const { socket } = message as { socket: { remotePort: number } };
      if (socket.remotePort === address.port) Reflect.set(socket, 'setTypeOfService', setTos);
    };
    connected.subscribe(instrument);
    try {
      headlessHost.net.configureWorkerSockets?.(address.port, lifetime.signal);
      const read = async () => (await fetch(url, { headers: { connection: 'close' } })).text();
      expect(await read()).toBe('ok');
      expect(setTos).not.toHaveBeenCalled();
      lifetime.abort();
      expect(await read()).toBe('ok');
      expect(setTos).toHaveBeenCalled();
    } finally {
      lifetime.abort();
      connected.unsubscribe(instrument);
      server.close();
    }
  });

  it('keeps the same worker when a slow health response succeeds on the final probe', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-slow-'));
    directories.push(dir);
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(await freePort())}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry, FAKE_HEALTH_DELAY_MS: '180' },
      onNotice: (message) => notices.push(message),
      healthProbeIntervalMs: 400,
      healthProbeTimeoutMs: 80,
    });
    try {
      await vi.waitFor(() => expect(headless.health().state).toBe('Suspect'), { timeout: 3_000 });
      await vi.waitFor(() => expect(headless.health().state).not.toBe('Suspect'), { timeout: 3_000 });
      expect(headless.health()).toMatchObject({ state: 'Ready', generation: 1, consecutiveProbeFailures: 0 });
    } finally {
      await headless.close();
    }
  });

  it('transitions Suspect -> Draining -> Restarting -> Ready for a frozen ready worker', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-suspect-'));
    directories.push(dir);
    const entry = path.join(dir, 'fake-server.mjs');
    const freezeFile = path.join(dir, 'freeze');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const states: HeadlessHealthSnapshot['state'][] = [];
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(await freePort())}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry, FAKE_FREEZE_HEALTH_FILE: freezeFile },
      onNotice: (message) => notices.push(message),
      restart: FAST_RESTART,
      healthProbeIntervalMs: 80,
      healthProbeTimeoutMs: 120,
      healthProbeFailureThreshold: 3,
      onStateChange: (snapshot) => states.push(snapshot.state),
    });
    const ready = vi.fn();
    headless.onReady(ready);
    try {
      const firstPid = await pidOf(headless.url);
      fs.writeFileSync(freezeFile, '1');
      await vi.waitFor(() => expect(states).toContain('Suspect'), { timeout: 5_000 });
      await vi.waitFor(() => expect(states).toContain('Restarting'), { timeout: 5_000 });
      expect(notices).toContain(
        'headless server health probe failed 3 consecutive times (last: timeout after 120ms); restarting it',
      );
      fs.rmSync(freezeFile, { force: true });
      await vi.waitFor(() => expect(ready).toHaveBeenCalledOnce(), { timeout: 5_000 });
      const secondPid = await pidOf(headless.url);
      expect(secondPid).not.toBe(firstPid);
      expect(headless.health().state).toBe('Ready');
    } finally {
      await headless.close();
    }
  });

  it('enters explicit Degraded state when exit-75 recycle loop exceeds its separate budget', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-recycle-loop-'));
    directories.push(dir);
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const headless = await startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(await freePort())}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry },
      onNotice: (message) => notices.push(message),
      restart: {
        backoffMs: [10],
        crashLoopLimit: 10,
        crashLoopWindowMs: 10_000,
        recycleLoopLimit: 1,
        recycleLoopWindowMs: 10_000,
        recycleBackoffMs: [10],
      },
    });
    try {
      await fetch(`${headless.url}/exit/75`).catch(() => undefined);
      await vi.waitFor(() => expect(headless.health()).toMatchObject({ generation: 2, state: 'Ready' }), {
        timeout: 5_000,
      });
      await fetch(`${headless.url}/exit/75`).catch(() => undefined);
      await vi.waitFor(() => expect(headless.health().state).toBe('Degraded'), { timeout: 5_000 });
      expect(headless.health().reason).toContain('recycle loop exhausted');
      expect(headless.health().crashesInWindow).toBe(0);
    } finally {
      await headless.close();
    }
  });

  it('reclaims abandoned po-web-* token directories only after dead-PID verification', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-reclaim-'));
    directories.push(root);
    const deadDir = path.join(root, 'po-web-dead-owner');
    const liveDir = path.join(root, 'po-web-live-owner');
    const unknownDir = path.join(root, 'po-web-no-owner');
    const invalidDir = path.join(root, 'po-web-bad-owner');
    for (const dir of [deadDir, liveDir, unknownDir, invalidDir]) fs.mkdirSync(dir, { recursive: true });
    // Pick a PID guaranteed not to exist on this machine.
    fs.writeFileSync(path.join(deadDir, 'owner-pid'), '99999999');
    fs.writeFileSync(path.join(liveDir, 'owner-pid'), String(process.pid));
    fs.writeFileSync(path.join(invalidDir, 'owner-pid'), 'not-a-pid');

    const result = await reclaimAbandonedTokenDirs(headlessHost, root);
    expect(result).toEqual({ reclaimed: 1, skipped: 3 });
    expect(fs.existsSync(deadDir)).toBe(false);
    expect(fs.existsSync(liveDir)).toBe(true);
    expect(fs.existsSync(unknownDir)).toBe(true);
    expect(fs.existsSync(invalidDir)).toBe(true);
  });

  it('reports sanitized error codes when token directory scan or cleanup fails', async () => {
    const noticesSeen: string[] = [];
    const scanFailHost: HeadlessProcessHost = {
      ...headlessHost,
      files: {
        ...headlessHost.files,
        readdir: async () => {
          throw Object.assign(new Error('directory scan failed'), { code: 42 });
        },
      },
    };
    const scanResult = await reclaimAbandonedTokenDirs(scanFailHost, '/tmp/nonexistent', (msg) =>
      noticesSeen.push(msg),
    );
    expect(scanResult).toEqual({ reclaimed: 0, skipped: 0 });
    expect(noticesSeen).toEqual(['Could not scan for abandoned headless token directories (unknown).']);

    noticesSeen.length = 0;
    const rmFailHost: HeadlessProcessHost = {
      ...headlessHost,
      isProcessAlive: () => false,
      files: {
        ...headlessHost.files,
        readdir: async () => ['po-web-secret-dir'],
        readFile: async () => '99999999',
        rm: async () => {
          throw Object.assign(new Error('permission denied /tmp/po-web-secret-dir'), { code: 'EACCES' });
        },
      },
    };
    const rmResult = await reclaimAbandonedTokenDirs(rmFailHost, '/tmp', (msg) => noticesSeen.push(msg));
    expect(rmResult).toEqual({ reclaimed: 0, skipped: 1 });
    expect(noticesSeen).toEqual(['Could not remove an abandoned headless token directory (EACCES); cleanup deferred.']);
  });

  it('cancels abrupt startup via AbortSignal, terminating the child and removing its token dir', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-abort-startup-'));
    directories.push(dir);
    const readyFile = path.join(dir, 'ready');
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const controller = new AbortController();
    let spawnedPid: number | undefined;
    let tokenDir: string | undefined;
    let resolveSpawned!: () => void;
    const spawned = new Promise<void>((resolve) => {
      resolveSpawned = resolve;
    });
    const startup = startHeadless({
      host: headlessHost,
      url: `http://127.0.0.1:${String(await freePort())}`,
      environment: { ...process.env, PO_SERVER_COMMAND: entry, FAKE_READY_FILE: readyFile },
      onNotice: (message) => notices.push(message),
      readyTimeoutMs: 30_000,
      signal: controller.signal,
      onSpawn: (child) => {
        spawnedPid = child.pid;
        const flagIndex = child.spawnargs.indexOf('--auth-token-file');
        if (flagIndex !== -1 && child.spawnargs[flagIndex + 1]) {
          tokenDir = path.dirname(child.spawnargs[flagIndex + 1]!);
        }
        resolveSpawned();
      },
    });
    try {
      await spawned;
      expect(spawnedPid).toBeDefined();
      expect(tokenDir).toBeDefined();
      expect(fs.existsSync(tokenDir!)).toBe(true);

      controller.abort(new Error('abrupt startup cancel'));
      await expect(startup).rejects.toThrow('abrupt startup cancel');
      expect(fs.existsSync(tokenDir!)).toBe(false);
      await vi.waitFor(
        () => {
          try {
            process.kill(spawnedPid!, 0);
            throw new Error('child still alive');
          } catch (error) {
            expect((error as NodeJS.ErrnoException).code).toBe('ESRCH');
          }
        },
        { timeout: 5_000 },
      );
    } finally {
      controller.abort();
      await expect(startup).rejects.toBe(controller.signal.reason);
    }
  });

  it('rejects a pre-aborted startup signal without spawning a child', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-preabort-startup-'));
    directories.push(dir);
    const entry = path.join(dir, 'fake-server.mjs');
    fs.writeFileSync(entry, FAKE_HEADLESS);
    const controller = new AbortController();
    controller.abort(new Error('already cancelled'));
    const onSpawn = vi.fn();
    await expect(
      startHeadless({
        host: headlessHost,
        url: `http://127.0.0.1:${String(await freePort())}`,
        environment: { ...process.env, PO_SERVER_COMMAND: entry },
        onNotice: (message) => notices.push(message),
        signal: controller.signal,
        onSpawn,
      }),
    ).rejects.toThrow('already cancelled');
    expect(onSpawn).not.toHaveBeenCalled();
  });
});

describe('nextRestart', () => {
  const policy = { backoffMs: [100, 1_000], crashLoopLimit: 2, crashLoopWindowMs: 1_000 };

  it('restarts a recycle immediately without counting it as a crash', () => {
    expect(nextRestart(75, [1, 2], 3, policy)).toEqual({ delayMs: 0, crashes: [1, 2] });
  });

  it('backs off on repeated crashes and gives up past the limit', () => {
    expect(nextRestart(1, [], 0, policy)).toEqual({ delayMs: 100, crashes: [0] });
    expect(nextRestart(null, [0], 10, policy)).toEqual({ delayMs: 1_000, crashes: [0, 10] });
    expect(nextRestart(1, [0, 10], 20, policy)).toBeUndefined();
  });

  it('forgets crashes older than the window', () => {
    expect(nextRestart(1, [0, 10], 2_000, policy)).toEqual({ delayMs: 100, crashes: [2_000] });
  });
});
