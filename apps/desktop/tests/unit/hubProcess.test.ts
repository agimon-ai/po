import type { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { nodeRuntimeExecutable, startHub } from '../../src/adapters/hubProcess';
import type { HubChildStatus, HubLaunchPlan, HubSupervision } from '../../src/types/hub';

describe('the Electron Node runtime', () => {
  it('uses the background helper on macOS so sessions do not appear in the Dock', async () => {
    const executable = '/Applications/Po.app/Contents/MacOS/Po';
    const exists = vi.fn(async () => true);

    const result = await nodeRuntimeExecutable(path, executable, 'darwin', exists);

    expect(result).toBe(
      path.join('/Applications/Po.app/Contents/Frameworks', 'Po Helper.app', 'Contents/MacOS/Po Helper'),
    );
    expect(exists).toHaveBeenCalledWith(result);
  });

  it('falls back to the main executable when a macOS helper is unavailable', async () => {
    const executable = '/Applications/Po.app/Contents/MacOS/Po';
    expect(await nodeRuntimeExecutable(path, executable, 'darwin', async () => false)).toBe(executable);
  });

  it('keeps the main executable on other platforms', async () => {
    const executable = '/opt/po/po';
    expect(await nodeRuntimeExecutable(path, executable, 'linux', async () => true)).toBe(executable);
  });
});

class FakeChild extends EventEmitter {
  pid: number | undefined = 1;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  connected = true;
  send = vi.fn();
  kill = vi.fn((_signal?: NodeJS.Signals) => {
    this.exit(0);
    return true;
  });
  exit(code: number): void {
    this.exitCode = code;
    this.emit('exit', code, null);
  }
  /** What Node does when the executable cannot be started: no pid, an error event and no exit event. */
  failToSpawn(): void {
    this.pid = undefined;
    this.emit('error', new Error('spawn ENOENT'));
  }
}

const plan: HubLaunchPlan = {
  entry: '/po/web.mjs',
  headlessEntry: '/po/headless.mjs',
  host: '127.0.0.1',
  port: 4_001,
  headlessPort: 4_002,
  tokenFile: '/po/token',
  token: 'token',
  environment: {},
  executable: '/po/node',
  orgLibraryDir: '/po/org-library',
  cwd: '/po',
};

describe('startup stages', () => {
  afterEach(() => vi.unstubAllGlobals());

  function launch(events: string[]) {
    const children: FakeChild[] = [];
    const host = {
      spawn: (() => {
        const child = new FakeChild();
        children.push(child);
        events.push('spawn');
        return child;
      }) as unknown as typeof spawn,
      attachElectronBridge: () => {},
    };
    const start = () =>
      startHub(
        plan,
        host,
        (message) => {
          if (message.startsWith('headless server serving')) events.push('serving');
        },
        undefined,
        undefined,
        { backoffMs: [0], crashLoopLimit: 5, crashLoopWindowMs: 1_000 },
        undefined,
        undefined,
        undefined,
        undefined,
        (stage) => events.push(stage),
      );
    return { children, start };
  }

  it('reports each child after its own health check and stays silent on a later restart', async () => {
    const events: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      events.push(`health:${new URL(url).port}`);
      return new Response('{}');
    });
    const { children, start } = launch(events);

    const hub = await start();
    const startup = [
      'spawn',
      'health:4002',
      'headless-health-ready',
      'spawn',
      'health:4001',
      'presentation-health-ready',
      'serving',
    ];
    expect(events).toEqual(startup);

    children[0]!.exit(1);
    await vi.waitFor(() => expect(events.filter((event) => event === 'serving')).toHaveLength(2));
    expect(events).toEqual([...startup, 'spawn', 'health:4002', 'serving']);
    await hub.stop();
  });

  it('reports nothing for a child that exits before it is healthy', async () => {
    const events: string[] = [];
    const { children, start } = launch(events);
    vi.stubGlobal('fetch', async () => {
      children[0]!.exit(1);
      return new Response('{}', { status: 503 });
    });

    await expect(start()).rejects.toThrow('headless server process exited');
    expect(events).toEqual(['spawn']);
  });
});

describe('hub supervision', () => {
  afterEach(() => vi.unstubAllGlobals());

  const probes: HubSupervision = { probeIntervalMs: 5, probeTimeoutMs: 20, missedProbeLimit: 2 };
  const never = { probeIntervalMs: 60_000 };

  /** Answers like the real pair: the presentation forwards /api/health to the headless server. */
  function createHub(supervision: HubSupervision, policy: { backoffMs?: number[]; crashLoopLimit?: number } = {}) {
    const headless: FakeChild[] = [];
    const presentation: FakeChild[] = [];
    const states: HubChildStatus[] = [];
    const notices: string[] = [];
    const down = new Set<'headless' | 'presentation'>();
    const quit = new AbortController();
    vi.stubGlobal('fetch', async (address: string, init: RequestInit) => {
      const { port, pathname } = new URL(address);
      const hung =
        port === '4002'
          ? down.has('headless')
          : down.has('presentation') || (pathname === '/api/health' && down.has('headless'));
      if (!hung) return new Response(null);
      return await new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(init.signal!.reason);
        if (init.signal!.aborted) abort();
        else init.signal!.addEventListener('abort', abort, { once: true });
      });
    });
    const onSpawn = { headless: (_child: FakeChild) => {}, presentation: (_child: FakeChild) => {} };
    const host = {
      spawn: ((_file: string, args: string[]) => {
        const child = new FakeChild();
        const isHeadless = args.includes(plan.headlessEntry);
        (isHeadless ? headless : presentation).push(child);
        onSpawn[isHeadless ? 'headless' : 'presentation'](child);
        return child;
      }) as unknown as typeof spawn,
      attachElectronBridge: () => {},
    };
    const start = () =>
      startHub(
        plan,
        host,
        (message) => notices.push(message),
        undefined,
        undefined,
        {
          backoffMs: policy.backoffMs ?? [0],
          crashLoopLimit: policy.crashLoopLimit ?? 5,
          crashLoopWindowMs: 60_000,
          recycleLoopLimit: 2,
          recycleLoopWindowMs: 60_000,
        },
        undefined,
        undefined,
        quit.signal,
        undefined,
        undefined,
        { ...supervision, onState: (status) => states.push(status) },
      );
    const statesOf = (child: string, generation?: number) =>
      states
        .filter((status) => status.child === child && (generation ?? status.generation) === status.generation)
        .map((status) => status.state);
    const healthy = (child: string, generation: number) =>
      vi.waitFor(() => expect(statesOf(child, generation)).toContain('Healthy'));
    return { headless, presentation, states, notices, down, quit, onSpawn, start, statesOf, healthy };
  }

  it('fails startup at once when a child cannot be spawned', async () => {
    const hub = createHub(never);
    hub.onSpawn.headless = (child) => queueMicrotask(() => child.failToSpawn());
    hub.down.add('headless');

    await expect(hub.start()).rejects.toThrow('The headless server process could not start (spawn ENOENT).');
    expect(hub.presentation).toHaveLength(0);
  });

  it('fails startup at once when the headless server exits while the presentation is starting', async () => {
    const hub = createHub(never);
    hub.down.add('presentation');
    hub.onSpawn.presentation = () => queueMicrotask(() => hub.headless[0]!.exit(1));

    await expect(hub.start()).rejects.toThrow('The headless server process exited (code 1, signal null).');
    expect(hub.presentation[0]!.kill).toHaveBeenCalledWith('SIGTERM');
    expect(hub.headless).toHaveLength(1);
  });

  it('restarts only the child that exited, and repeats the presentation launch handshake', async () => {
    const hub = createHub(never);
    const running = await hub.start();

    hub.presentation[0]!.exit(1);
    await hub.healthy('presentation', 2);
    expect(hub.statesOf('presentation')).toEqual(['Starting', 'Healthy', 'Restarting', 'Starting', 'Healthy']);
    expect(hub.headless).toHaveLength(1);
    hub.presentation[1]!.emit('message', { type: 'po:desktop-launch:ready', version: 1 });
    expect(hub.presentation[1]!.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'po:desktop-launch:authorize', headlessOrigin: 'http://127.0.0.1:4002' }),
    );

    hub.headless[0]!.exit(1);
    await hub.healthy('headless', 2);
    expect(hub.presentation).toHaveLength(2);
    // The replaced process can no longer change anything.
    hub.headless[0]!.emit('exit', 1, null);
    expect(hub.statesOf('headless')).toEqual(['Starting', 'Healthy', 'Restarting', 'Starting', 'Healthy']);
    await running.stop();
  });

  it('retries a failed respawn but keeps a running child that reports an error', async () => {
    const hub = createHub(never);
    const running = await hub.start();
    hub.headless[0]!.emit('error', new Error('channel closed'));
    expect(hub.statesOf('headless')).toEqual(['Starting', 'Healthy']);

    hub.onSpawn.headless = (child) => {
      if (hub.headless.length === 2) queueMicrotask(() => child.failToSpawn());
    };
    hub.headless[0]!.exit(1);
    await hub.healthy('headless', 3);
    expect(hub.states).toContainEqual({
      child: 'headless',
      state: 'Restarting',
      generation: 2,
      reason: 'could not start (spawn ENOENT)',
    });
    await running.stop();
  });

  it('replaces a hung headless server without blaming the presentation that forwards to it', async () => {
    const hub = createHub(probes);
    const running = await hub.start();
    hub.onSpawn.headless = () => hub.down.delete('headless');
    hub.down.add('headless');

    await hub.healthy('headless', 2);
    expect(hub.statesOf('headless', 1)).toEqual(['Starting', 'Healthy', 'Suspect', 'Restarting']);
    expect(hub.headless[0]!.kill).toHaveBeenCalledWith('SIGTERM');
    expect(hub.statesOf('presentation')).toEqual(['Starting', 'Healthy']);
    await running.stop();
  });

  it('checks both processes at once after a wake instead of at the next interval', async () => {
    const hub = createHub({ ...never, probeTimeoutMs: 20, missedProbeLimit: 1 });
    const running = await hub.start();
    running.recheck();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(hub.headless).toHaveLength(1);

    hub.onSpawn.headless = () => hub.down.delete('headless');
    hub.down.add('headless');
    running.recheck();
    await hub.healthy('headless', 2);
    expect(hub.presentation).toHaveLength(1);
    await running.stop();
  });

  it('replaces a hung presentation and clears a single missed check', async () => {
    const hub = createHub({ ...probes, missedProbeLimit: 3 });
    const running = await hub.start();
    hub.down.add('presentation');
    await vi.waitFor(() => expect(hub.statesOf('presentation')).toContain('Suspect'), { interval: 1 });
    hub.down.delete('presentation');
    await vi.waitFor(() => expect(hub.statesOf('presentation').at(-1)).toBe('Healthy'));
    expect(hub.presentation).toHaveLength(1);

    hub.onSpawn.presentation = () => hub.down.delete('presentation');
    hub.down.add('presentation');
    await hub.healthy('presentation', 2);
    expect(hub.headless).toHaveLength(1);
    await running.stop();
  });

  it.each([
    ['crash', 1, 'keeps failing'],
    ['recycle', 75, 'keeps recycling'],
  ])('stops restarting a %s loop and reports it as degraded', async (_kind, code, reason) => {
    const hub = createHub(never, { crashLoopLimit: 2 });
    const running = await hub.start();
    for (const generation of [1, 2, 3]) {
      await hub.healthy('headless', generation);
      hub.headless[generation - 1]!.exit(code);
    }

    expect(hub.states.at(-1)).toEqual({
      child: 'headless',
      state: 'Degraded',
      generation: 3,
      reason: expect.stringContaining(reason),
    });
    expect(hub.notices.at(-1)).toContain('not restarting it again');
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(hub.headless).toHaveLength(3);
    await running.stop();
  });

  it.each(['Quit', 'stop'])('starts nothing after %s during a restart delay', async (how) => {
    const hub = createHub(never, { backoffMs: [20] });
    const running = await hub.start();
    hub.headless[0]!.exit(1);
    hub.presentation[0]!.exit(1);
    if (how === 'Quit') hub.quit.abort();
    await running.stop();

    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hub.headless).toHaveLength(1);
    expect(hub.presentation).toHaveLength(1);
  });

  it('stops a replacement that is still starting', async () => {
    const hub = createHub(never);
    const running = await hub.start();
    hub.down.add('headless');
    hub.headless[0]!.exit(1);
    await vi.waitFor(() => expect(hub.headless).toHaveLength(2));
    await running.stop();

    expect(hub.headless[1]!.kill).toHaveBeenCalledWith('SIGTERM');
    expect(hub.statesOf('headless')).toEqual(['Starting', 'Healthy', 'Restarting', 'Starting']);
  });
});
