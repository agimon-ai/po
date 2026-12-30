import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createStudioManager } from '../../src/services/hyperframesStudio';
import {
  buildStudioEnvironment,
  createStudioProcessLauncher,
  STUDIO_TELEMETRY_ENV,
} from '../../src/services/studioHost';
import type { StudioLauncher, StudioProcess } from '../../src/services/studioHost/type';

function fakeProcess(): StudioProcess & {
  emitOutput(text: string): void;
  emitExit(code: number | null, signal?: NodeJS.Signals | null): void;
  killed: boolean;
} {
  let exitCode: number | null = null;
  let signalCode: NodeJS.Signals | null = null;
  const outputListeners: ((chunk: string) => void)[] = [];
  const errorListeners: ((err: Error) => void)[] = [];
  const exitListeners: ((code: number | null, signal: NodeJS.Signals | null) => void)[] = [];
  let killed = false;
  return {
    get exitCode() {
      return exitCode;
    },
    get signalCode() {
      return signalCode;
    },
    get killed() {
      return killed;
    },
    onOutput(listener) {
      outputListeners.push(listener);
    },
    onError(listener) {
      errorListeners.push(listener);
    },
    onExit(listener) {
      exitListeners.push(listener);
    },
    kill(signal = 'SIGTERM') {
      killed = true;
      signalCode = signal;
      for (const listener of exitListeners) listener(null, signal);
    },
    emitOutput(text) {
      for (const listener of outputListeners) listener(text);
    },
    emitExit(code, signal = null) {
      exitCode = code;
      signalCode = signal;
      for (const listener of exitListeners) listener(code, signal);
    },
  };
}

describe('hyperframesStudio', () => {
  it('shares one launch across concurrent callers for the same folder', async () => {
    const proc = fakeProcess();
    const spawn = vi.fn(() => proc);
    const freePort = vi.fn(async () => 4312);
    const launcher: StudioLauncher = {
      spawn,
      freePort,
      fetch: vi.fn(async () => Response.json({ projects: [{ id: 'proj-1', dir: '/ws/video' }] })) as typeof fetch,
    };
    const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
    const [a, b] = await Promise.all([manager.ensure('/ws/video'), manager.ensure('/ws/video')]);
    expect(a).toEqual(b);
    expect(a.projectId).toBe('proj-1');
    expect(freePort).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(manager.running()).toHaveLength(1);
    manager.dispose();
    expect(proc.killed).toBe(true);
    expect(manager.running()).toHaveLength(0);
  });

  it('releases the failed launch and permits a fresh launch after reload', async () => {
    const first = fakeProcess();
    const second = fakeProcess();
    let attempts = 0;
    const manager = createStudioManager(
      { runExit: Effect.runPromiseExit },
      {
        freePort: async () => 4312,
        spawn: () => (++attempts === 1 ? first : second),
        fetch: async () =>
          attempts === 1 ? new Response('invalid') : Response.json({ projects: [{ id: 'demo', dir: '/ws/video' }] }),
      },
    );
    await expect(manager.ensure('/ws/video')).rejects.toThrow(/invalid JSON/);
    expect(first.killed).toBe(true);
    await expect(manager.ensure('/ws/video')).resolves.toMatchObject({ projectId: 'demo' });
    first.emitExit(1);
    expect(manager.running()).toHaveLength(1);
    manager.dispose();
    manager.dispose();
    expect(second.killed).toBe(true);
    expect(manager.running()).toHaveLength(0);
  });

  it('rejects a sole project whose dir does not match the target folder', async () => {
    const proc = fakeProcess();
    let polls = 0;
    const launcher: StudioLauncher = {
      spawn: () => proc,
      freePort: async () => 4312,
      fetch: vi.fn(async () => {
        polls += 1;
        if (polls >= 2) proc.emitExit(1);
        return Response.json({ projects: [{ id: 'other', dir: '/ws/other' }] });
      }) as typeof fetch,
    };
    const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
    await expect(manager.ensure('/ws/video')).rejects.toThrow(/Studio exited/);
  });

  it('rejects Studio announcing a non-loopback host', async () => {
    const proc = fakeProcess();
    const launcher: StudioLauncher = {
      spawn: () => {
        queueMicrotask(() => proc.emitOutput('Server http://0.0.0.0:4312\n'));
        return proc;
      },
      freePort: async () => 4312,
      fetch: vi.fn(async () => new Response('not ready', { status: 503 })) as typeof fetch,
    };
    const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
    await expect(manager.ensure('/ws/video')).rejects.toThrow(/non-loopback host/);
    expect(proc.killed).toBe(true);
  });

  it('cancels pending launch during freePort() without spawning an orphan child', async () => {
    let resolvePort!: (port: number) => void;
    const spawn = vi.fn(() => fakeProcess());
    const launcher: StudioLauncher = {
      spawn,
      freePort: () =>
        new Promise<number>((resolve) => {
          resolvePort = resolve;
        }),
      fetch: vi.fn() as typeof fetch,
    };
    const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
    const pending = manager.ensure('/ws/video');
    expect(manager.stop('/ws/video')).toBe(true);
    resolvePort(4312);
    await expect(pending).rejects.toThrow(/stopped/);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('cancels pending launch during readiness polling and kills the child', async () => {
    const proc = fakeProcess();
    let resolveFetch!: (response: Response) => void;
    const launcher: StudioLauncher = {
      spawn: () => proc,
      freePort: async () => 4312,
      fetch: vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            resolveFetch = resolve;
          }),
      ) as typeof fetch,
    };
    const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
    const pending = manager.ensure('/ws/video');
    await new Promise((resolve) => setTimeout(resolve, 10));
    manager.dispose();
    resolveFetch(Response.json({ projects: [{ id: 'proj-1', dir: '/ws/video' }] }));
    await expect(pending).rejects.toThrow(/stopped/);
    expect(proc.killed).toBe(true);
  });

  it('strips ambient secrets when building the Studio child environment', () => {
    const env = buildStudioEnvironment({
      environment: {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-secret',
        AWS_SECRET_ACCESS_KEY: 'aws-secret',
        CHROME_PATH: '/usr/bin/chromium',
      },
      homeDirectory: '/home/po',
    });
    expect(env.PATH).toBe('/usr/bin');
    expect(env.HOME).toBe('/home/po');
    expect(env.CHROME_PATH).toBe('/usr/bin/chromium');
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1');
    expect(env).toMatchObject(STUDIO_TELEMETRY_ENV);
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
  });

  it('allocates a free loopback port via the Studio launcher', async () => {
    const platform = createNodePlatform();
    const launcher = createStudioProcessLauncher({
      path: platform.path,
      hostProcess: platform.hostProcess,
      hostNetwork: platform.hostNetwork,
      hostRuntime: platform,
      environment: {},
    });
    const port = await launcher.freePort();
    expect(Number.isInteger(port)).toBe(true);
    expect(port).toBeGreaterThan(0);
  });

  it('follows announced loopback port, rejects invalid JSON, and returns false when stopping unknown folder', async () => {
    const proc = fakeProcess();
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('http://127.0.0.1:4399')) {
        return Response.json({ projects: [{ id: 'shifted', dir: '/ws/video' }] });
      }
      return new Response('not ready', { status: 503 });
    }) as typeof fetch;
    const manager = createStudioManager(
      { runExit: Effect.runPromiseExit },
      {
        spawn: () => {
          queueMicrotask(() => proc.emitOutput('Server http://127.0.0.1:4399\n'));
          return proc;
        },
        freePort: async () => 4312,
        fetch: fetchMock,
      },
    );
    expect(manager.stop('/ws/none')).toBe(false);
    const handle = await manager.ensure('/ws/video');
    expect(handle.port).toBe(4399);
    expect(handle.projectId).toBe('shifted');
    manager.dispose();

    const badJson = createStudioManager(
      { runExit: Effect.runPromiseExit },
      {
        spawn: () => fakeProcess(),
        freePort: async () => 4312,
        fetch: vi.fn(async () => new Response('not-json', { status: 200 })) as typeof fetch,
      },
    );
    await expect(badJson.ensure('/ws/video')).rejects.toThrow(/invalid JSON/);
  });
});

describe('Studio performance', () => {
  it('bounds Studio fan-out and releases all children', async () => {
    const projects = Array.from({ length: 8 }, (_, i) => ({ id: String(i), dir: '/ws/video-' + i }));
    const dirs = Array.from({ length: 256 }, (_, i) => projects[i % projects.length].dir);
    const samples: number[] = [];
    let ports = 0;
    let launches = 0;
    let polls = 0;
    let activePolls = 0;
    let peakPolls = 0;
    let children = 0;
    let peakChildren = 0;
    const launcher: StudioLauncher = {
      freePort: async () => 4312 + ports++,
      spawn() {
        launches++;
        const child = fakeProcess();
        peakChildren = Math.max(peakChildren, ++children);
        child.onExit(() => {
          children--;
        });
        return child;
      },
      fetch: vi.fn(async () => {
        polls++;
        peakPolls = Math.max(peakPolls, ++activePolls);
        await Promise.resolve();
        activePolls--;
        return Response.json({ projects });
      }) as typeof fetch,
    };
    for (let round = 0; round < 30; round++) {
      const manager = createStudioManager({ runExit: Effect.runPromiseExit }, launcher);
      try {
        const start = performance.now();
        const handles = await Promise.all(dirs.map((dir) => manager.ensure(dir)));
        samples.push(performance.now() - start);
        expect(handles.map((handle) => handle.dir)).toEqual(dirs);
        expect(manager.running()).toHaveLength(projects.length);
      } finally {
        manager.dispose();
      }
      expect(children).toBe(0);
      expect(activePolls).toBe(0);
    }
    expect(launches).toBe(samples.length * projects.length);
    expect(ports).toBe(launches);
    expect(polls).toBe(launches);
    expect(peakPolls).toBeLessThanOrEqual(projects.length);
    expect(peakChildren).toBe(projects.length);
    if (process.env.PO_PERF === '1') {
      samples.sort((a, b) => a - b);
      const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1];
      console.log('Studio fan-out', {
        rounds: samples.length,
        calls: dirs.length * samples.length,
        ports,
        launches,
        polls,
        peakPolls,
        peakChildren,
        children,
        p50Ms: percentile(0.5),
        p95Ms: percentile(0.95),
      });
    }
  });
});
