import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BaseBundlerService } from '../../../src/services/BundlerService/BaseBundlerService';
import { ChildBundlerService } from '../../../src/services/BundlerService/ChildBundlerService';
import type { ChildRequest } from '../../../src/services/BundlerService/childProtocol';

const workspaceRoot = '/workspace/child-bundler-test';
const appPath = `${workspaceRoot}/app`;
const state = { url: 'http://localhost:4321', port: 4321, appPath };
const options = {
  componentPath: `${appPath}/Button.stories.tsx`,
  storyName: 'Primary',
  appPath,
  args: { label: 'IPC', nested: { enabled: true } },
  themePath: 'theme.ts',
  darkMode: true,
  cssFiles: ['styles.css'],
  rootComponent: 'Root.tsx',
  unistylesConfig: 'unistyles.ts',
};

type Mode =
  | 'normal'
  | 'error'
  | 'hold'
  | 'stubborn'
  | 'initialize-error'
  | 'initialize-hold'
  | 'bad-reply'
  | 'bad-result';

// Only the IPC boundary is real here. This child never imports Vite or writes files.
function helperScript(mode: Mode): string {
  return `
    const mode = ${JSON.stringify(mode)};
    const state = ${JSON.stringify(state)};
    const empty = { url: null, port: null, appPath: null };
    const requests = [];
    if (mode === 'stubborn') setInterval(() => {}, 1000);
    process.on('disconnect', () => {
      if (mode !== 'stubborn') process.exit(0);
    });
    process.on('message', (request) => {
      requests.push(request);
      const { id, method } = request;
      const success = (result, snapshot = state) => process.send({ id, ok: true, result, state: snapshot });
      const failure = () => process.send({ id, ok: false, error: {
        name: 'RenderFailure', message: 'child render exploded', stack: 'RenderFailure: child render exploded\\n    at child-render.js:7:3'
      }, state });
      if (method === 'initialize') {
        if (mode === 'initialize-hold') return;
        if (mode === 'initialize-error') return failure();
        return success(null, empty);
      }
      if (method === 'cleanup') return success(null, empty);
      if (mode === 'hold' || mode === 'stubborn') return;
      if (mode === 'error') return failure();
      if (mode === 'bad-reply') return process.send({ id, ok: true, state: { url: 42 } });
      if (mode === 'bad-result') return success({ port: 'not-a-port' });
      if (method === 'startDevServer') return success({ url: state.url, port: state.port });
      if (method === 'serveComponent') return success({
        url: state.url + '/component', htmlContent: JSON.stringify({ pid: process.pid, requests })
      });
      if (method === 'prerenderComponent') return success({ htmlFilePath: '/virtual/render.html' });
    });
  `;
}

const services: ChildBundlerService[] = [];
const children: ChildProcess[] = [];

function setup(mode: Mode = 'normal', bundler: 'vite-react' | 'vite-react-native' = 'vite-react') {
  const requests: ChildRequest[] = [];
  const launch = vi.fn((_entry: URL) => {
    const child = spawn(process.execPath, ['-e', helperScript(mode)], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    children.push(child);
    const send = child.send.bind(child);
    vi.spyOn(child, 'send').mockImplementation((...args: Parameters<typeof child.send>) => {
      requests.push(args[0] as ChildRequest);
      return send(...args);
    });
    return child;
  });
  const service = new ChildBundlerService(bundler, workspaceRoot, launch);
  services.push(service);
  return { service, launch, requests };
}

function expectEmptyState(service: ChildBundlerService) {
  expect(service.isServerRunning()).toBe(false);
  expect(service.getServerUrl()).toBeNull();
  expect(service.getServerPort()).toBeNull();
  expect(service.getCurrentAppPath()).toBeNull();
}

async function waitForRequest(requests: ChildRequest[], method: ChildRequest['method'], count = 1) {
  await expect.poll(() => requests.filter((request) => request.method === method).length).toBe(count);
}

async function expectExited(child: ChildProcess) {
  await expect.poll(() => child.exitCode !== null || child.signalCode !== null).toBe(true);
  expect(() => process.kill(child.pid!, 0)).toThrow();
}

afterEach(async () => {
  try {
    await Promise.all(services.splice(0).map((service) => service.cleanup()));
  } finally {
    for (const child of children.splice(0)) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await expectExited(child);
    }
    vi.restoreAllMocks();
  }
});

describe('ChildBundlerService IPC proxy', () => {
  it.each(['vite-react', 'vite-react-native'] as const)(
    'should lazily initialize %s once and cache reply state while forwarding render options',
    async (bundler) => {
      const { service, launch, requests } = setup('normal', bundler);
      expect(service).toBeInstanceOf(BaseBundlerService);
      expect(service.getBundlerId()).toBe(bundler === 'vite-react-native' ? 'vite-react-native' : 'vite');
      expect(service.getFrameworkId()).toBe('react');
      expectEmptyState(service);
      expect(launch).not.toHaveBeenCalled();

      expect(await service.startDevServer(appPath)).toEqual({ url: state.url, port: state.port });
      expect(service.isServerRunning()).toBe(true);
      expect(service.getServerUrl()).toBe(state.url);
      expect(service.getServerPort()).toBe(state.port);
      expect(service.getCurrentAppPath()).toBe(appPath);
      const rendered = await service.serveComponent(options);
      const observation = JSON.parse(rendered.htmlContent!);
      expect(observation.pid).toBe(children.at(-1)!.pid);
      expect(observation.pid).not.toBe(process.pid);
      expect(observation.requests).toEqual([
        { id: expect.any(Number), method: 'initialize', params: { bundler, workspaceRoot } },
        { id: expect.any(Number), method: 'startDevServer', params: appPath },
        { id: expect.any(Number), method: 'serveComponent', params: options },
      ]);
      expect(await service.prerenderComponent(options)).toEqual({ htmlFilePath: '/virtual/render.html' });
      expect(requests.at(-1)).toMatchObject({ method: 'prerenderComponent', params: options });
      expect(new Set(requests.map(({ id }) => id)).size).toBe(requests.length);
      expect(launch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['normal', 'error'] as const)('should close a one-shot static worker after the %s reply', async (mode) => {
    const { service, requests } = setup(mode);
    const result = service.prerenderComponent(options);
    if (mode === 'normal') await expect(result).resolves.toEqual({ htmlFilePath: '/virtual/render.html' });
    else await expect(result).rejects.toThrow('child render exploded');

    const child = children.at(-1)!;
    expect(child.exitCode).toBe(0);
    await expectExited(child);
    expect(requests.map(({ method }) => method)).toEqual(['initialize', 'prerenderComponent', 'cleanup']);
    expectEmptyState(service);
  });

  it('should still cancel an active one-shot static worker when its owner closes', async () => {
    const { service, requests } = setup('hold');
    const result = expect(service.prerenderComponent(options)).rejects.toThrow('cancelled by cleanup');
    await waitForRequest(requests, 'prerenderComponent');
    const closing = service.cleanup();
    await expect(service.prerenderComponent(options)).rejects.toThrow('Vite child is closing');
    await closing;
    await result;
    await expectExited(children.at(-1)!);
  });
  it('should preserve remote error name, message, stack and reply state', async () => {
    const { service } = setup('error');
    await expect(service.serveComponent(options)).rejects.toMatchObject({
      name: 'RenderFailure',
      message: 'child render exploded',
      stack: 'RenderFailure: child render exploded\n    at child-render.js:7:3',
    });
    expect(service.getServerUrl()).toBe(state.url);
    expect(service.getServerPort()).toBe(state.port);
    expect(service.getCurrentAppPath()).toBe(appPath);
  });

  it.each(['exit', 'disconnect'] as const)(
    'should reject every pending call on child %s without killing the parent or silently respawning',
    async (event) => {
      const { service, launch, requests } = setup('hold');
      const parentPid = process.pid;
      const pending = Promise.allSettled([service.startDevServer(appPath), service.serveComponent(options)]);
      await waitForRequest(requests, 'serveComponent');
      const child = children.at(-1)!;
      if (event === 'exit') child.kill('SIGKILL');
      else child.disconnect();
      const results = await pending;
      expect(results).toEqual([
        { status: 'rejected', reason: expect.any(Error) },
        { status: 'rejected', reason: expect.any(Error) },
      ]);
      await expect(service.prerenderComponent(options)).rejects.toBeInstanceOf(Error);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(process.pid).toBe(parentPid);
      expect(() => process.kill(parentPid, 0)).not.toThrow();
      await service.cleanup();
      await expectExited(child);
      expectEmptyState(service);
    },
  );

  it.each(['hold', 'stubborn', 'initialize-hold'] as const)(
    'should cancel pending work during cleanup (%s), wait for exit and allow reuse',
    async (mode) => {
      const { service, launch, requests } = setup(mode);
      const pending = Promise.allSettled([service.startDevServer(appPath), service.serveComponent(options)]);
      await waitForRequest(requests, mode === 'initialize-hold' ? 'initialize' : 'serveComponent');
      const child = children.at(-1)!;
      await Promise.all([service.cleanup(), service.cleanup()]);
      expect(await pending).toEqual([
        { status: 'rejected', reason: expect.any(Error) },
        { status: 'rejected', reason: expect.any(Error) },
      ]);
      await expectExited(child);
      if (mode === 'stubborn') expect(child.signalCode).toBe('SIGKILL');
      expect(requests.filter(({ method }) => method === 'cleanup')).toHaveLength(0);
      expectEmptyState(service);
      await service.cleanup();
      expect(launch).toHaveBeenCalledTimes(1);
      // The injected launcher stays the same; a new request must create a new process.
      const next = Promise.allSettled([service.startDevServer(appPath)]);
      await waitForRequest(requests, 'initialize', 2);
      expect(launch).toHaveBeenCalledTimes(2);
      expect(children.at(-1)!.pid).not.toBe(child.pid);
      await service.cleanup();
      expect((await next)[0].status).toBe('rejected');
    },
    10_000,
  );

  it('should request cleanup before disconnect when idle, reset state and reuse after repeated cleanup', async () => {
    const { service, launch, requests } = setup();
    await service.cleanup();
    expect(launch).not.toHaveBeenCalled();
    await service.startDevServer(appPath);
    const child = children.at(-1)!;
    const disconnected = new Promise<void>((resolve) =>
      child.once('disconnect', () => {
        expect(requests.at(-1)?.method).toBe('cleanup');
        resolve();
      }),
    );
    await service.cleanup();
    await disconnected;
    await expectExited(child);
    expectEmptyState(service);
    await service.cleanup();
    expect(requests.filter(({ method }) => method === 'cleanup')).toHaveLength(1);
    expect(await service.startDevServer(appPath)).toEqual({ url: state.url, port: state.port });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('should latch initialization failure and never send the requested method until cleanup', async () => {
    const { service, launch, requests } = setup('initialize-error');
    await expect(service.startDevServer(appPath)).rejects.toMatchObject({
      name: 'RenderFailure',
      message: 'child render exploded',
    });
    await expect(service.serveComponent(options)).rejects.toBeInstanceOf(Error);
    expect(requests.map(({ method }) => method)).toEqual(['initialize']);
    expect(launch).toHaveBeenCalledTimes(1);
    await service.cleanup();
    await expect(service.startDevServer(appPath)).rejects.toBeInstanceOf(Error);
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('should reject and latch a launch failure instead of falling back in process', async () => {
    const launch = vi.fn((_entry: URL): ChildProcess => {
      throw new Error('launch failed');
    });
    const service = new ChildBundlerService('vite-react', workspaceRoot, launch);
    services.push(service);
    await expect(service.startDevServer(appPath)).rejects.toThrow('launch failed');
    await expect(service.serveComponent(options)).rejects.toThrow('launch failed');
    expect(launch).toHaveBeenCalledTimes(1);
    await service.cleanup();
    await expect(service.startDevServer(appPath)).rejects.toThrow('launch failed');
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('should remain reusable when cleanup races a synchronous initialization launch failure', async () => {
    const { service, launch } = setup();
    launch.mockImplementationOnce(() => {
      throw new Error('launch failed during cleanup');
    });
    const pending = Promise.allSettled([service.startDevServer(appPath)]);
    await service.cleanup();
    expect((await pending)[0].status).toBe('rejected');
    expect(await service.startDevServer(appPath)).toEqual({ url: state.url, port: state.port });
    expect(launch).toHaveBeenCalledTimes(2);
  });

  it('should finish cleanup of a failed spawn with no PID even though Node never emits exit', async () => {
    const launch = vi.fn((_entry: URL) =>
      spawn('/definitely-missing-child-bundler-executable', [], {
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      }),
    );
    // No process is created, so there is no live child to tear down on failure.
    const service = new ChildBundlerService('vite-react', workspaceRoot, launch);
    const pending = Promise.allSettled([service.startDevServer(appPath)]);
    const closing = service.cleanup();
    expect((await pending)[0].status).toBe('rejected');
    expect(launch.mock.results[0].value.pid).toBeUndefined();
    await closing;
    expectEmptyState(service);
  }, 1000);

  it.each(['error', 'message'] as const)(
    'should ignore a late %s event from an old child after cleanup and reuse',
    async (event) => {
      const { service } = setup();
      await service.startDevServer(appPath);
      const oldChild = children.at(-1)!;
      await service.cleanup();
      await service.startDevServer(appPath);
      // A queued event from an earlier generation must not poison this one.
      if (event === 'error') oldChild.emit('error', new Error('late error from retired child'));
      else oldChild.emit('message', { malformed: 'retired child reply' });
      expect(service.getServerUrl()).toBe(state.url);
      await expect(service.prerenderComponent(options)).resolves.toEqual({ htmlFilePath: '/virtual/render.html' });
    },
  );

  it('should reject and latch an IPC send callback failure', async () => {
    const { service, launch } = setup();
    await service.startDevServer(appPath);
    const child = children.at(-1)!;
    vi.mocked(child.send).mockImplementationOnce((...args: Parameters<typeof child.send>) => {
      const callback = args.at(-1) as (error: Error | null) => void;
      queueMicrotask(() => callback(new Error('IPC send failed')));
      return false;
    });
    await expect(service.serveComponent(options)).rejects.toThrow('IPC send failed');
    await expect(service.prerenderComponent(options)).rejects.toBeInstanceOf(Error);
    expect(launch).toHaveBeenCalledTimes(1);
  });

  it.each(['bad-reply', 'bad-result'] as const)(
    'should reject malformed protocol data (%s) and latch the failure',
    async (mode) => {
      const { service, launch } = setup(mode);
      await expect(service.startDevServer(appPath)).rejects.toBeInstanceOf(Error);
      await expect(service.serveComponent(options)).rejects.toBeInstanceOf(Error);
      expect(launch).toHaveBeenCalledTimes(1);
    },
  );
});
