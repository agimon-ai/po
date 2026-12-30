import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  hasUnfinishedWork,
  createIdleRestart,
  backgroundRestartBlocker,
  createRestartReporter,
  restartBlocker,
  holdsRestart,
  keepRelayIntent,
  keepTunnelIntent,
  prepareSessionRestore,
  readRecycleState,
  readRecycleFile,
  RECYCLE_FILE,
  RELAY_INTENT_FILE,
  relayIntentKept,
  reopenRecycledSessions,
  TEST_IDLE_RESTART_DEBOUNCE_ENV,
  TEST_IDLE_RESTART_LIMIT_ENV,
  SUPERSEDED_FIFO_CAP,
  takeTunnelIntent,
  TUNNEL_INTENT_FILE,
  testIdleRestartOverrides,
  writeRecycleFile,
} from '../../src/builders/server/idleRestart';
import { createPackageReloadCheck } from '../../src/builders/server/packageReloadCheck';

it('reports every check but limits unchanged notices to five-minute reminders', () => {
  const notice = vi.fn();
  const record = vi.fn();
  const reporter = createRestartReporter(notice, record);
  for (let age = 30_000; age <= 720_000; age += 30_000) reporter.report('runner', age);
  expect(record).toHaveBeenCalledTimes(24);
  expect(notice.mock.calls.map(([text]) => text)).toEqual(
    [30000, 330000, 630000].map((age) => `Idle restart blocked: category=runner pending_age_ms=${age}`),
  );
  reporter.report('team_task', 750_000);
  reporter.report('team_task', 30_000);
  reporter.reset();
  reporter.report('team_task', 30_000);
  expect(notice).toHaveBeenCalledTimes(6);
});

it('rechecks background work and session identity after reading turn state', async () => {
  const hosts = [{}];
  let work: string | undefined;
  const check = () =>
    restartBlocker(
      () => hosts,
      () => work,
      async () => false,
    );
  const first = check();
  work = 'team_task';
  expect(await first).toBe('team_task');
  work = undefined;
  const second = check();
  hosts[0] = {};
  expect(await second).toBe('sessions_changed');
  expect(await check()).toBeUndefined();
});
function harness(busy: () => Promise<boolean> = async () => false) {
  const timers: { callback: () => void; ms: number; cancelled: boolean }[] = [];
  const restart = vi.fn();
  const onError = vi.fn();
  const idle = createIdleRestart({
    busy,
    restart,
    onError,
    limit: 3,
    debounceMs: 30_000,
    setTimer: (callback, ms) => {
      const timer = { callback, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  });
  const fire = async () => {
    const live = timers.filter((timer) => !timer.cancelled);
    for (const timer of live) {
      timer.cancelled = true;
      timer.callback();
    }
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { idle, timers, restart, onError, fire };
}

describe('createIdleRestart', () => {
  it('waits for active work before a required restart below the retention limit', async () => {
    let busy = true;
    const { idle, fire, restart, timers } = harness(async () => busy);
    idle.requestWhenIdle();
    idle.requestWhenIdle();
    expect(idle.pending()).toBe(true);
    expect(idle.supersededCount()).toBe(0);
    expect(timers).toHaveLength(1);
    await fire();
    expect(restart).not.toHaveBeenCalled();
    busy = false;
    await fire();
    idle.requestWhenIdle();
    await fire();
    expect(restart).toHaveBeenCalledTimes(1);
    idle.dispose();
  });

  it('reports numeric retention counts and pending age without resetting on activity', async () => {
    let now = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { idle, fire } = harness();
      idle.supersede(['a']);
      expect(idle.supersededCount()).toBe(1);
      expect(idle.pendingAgeMs()).toBe(0);
      idle.supersede(['b', 'c', 'c']);
      now += 500;
      idle.poke();
      expect(idle.supersededCount()).toBe(3);
      expect(idle.pendingAgeMs()).toBe(500);
      await fire();
      expect(idle.pendingAgeMs()).toBe(0);
      idle.dispose();
      expect(idle.pendingAgeMs()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('becomes pending at the limit, counting each superseded URL once', async () => {
    const { idle, timers, restart, fire } = harness();
    idle.supersede(['a', 'b', 'a']);
    expect(idle.pending()).toBe(false);
    idle.poke();
    expect(timers).toHaveLength(0);
    idle.supersede(['c']);
    expect(idle.pending()).toBe(true);
    expect(timers.at(-1)?.ms).toBe(30_000);
    await fire();
    expect(restart).toHaveBeenCalledTimes(1);
    idle.poke();
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
  });

  it.each(['turn', 'compaction', 'terminal'])(
    'waits while a %s is running and re-checks after the debounce',
    async () => {
      let busy = true;
      const { idle, restart, fire } = harness(async () => busy);
      idle.supersede(['a', 'b', 'c']);
      await fire();
      expect(restart).not.toHaveBeenCalled();
      busy = false;
      idle.poke();
      await fire();
      expect(restart).toHaveBeenCalledTimes(1);
    },
  );

  it('never pushes an armed check back, even under a steady stream of pokes', async () => {
    const { idle, timers, restart, fire } = harness();
    idle.supersede(['a', 'b', 'c']);
    for (let index = 0; index < 50; index++) idle.poke();
    expect(timers).toHaveLength(1);
    expect(timers[0]!.cancelled).toBe(false);
    await fire();
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('re-arms one check after a busy or failed check, without waiting for a poke', async () => {
    const results: (boolean | Error)[] = [true, new Error('boom'), false];
    const { idle, timers, restart, onError, fire } = harness(async () => {
      const next = results.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    idle.supersede(['a', 'b', 'c']);
    await fire();
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(1);
    await fire();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    await fire();
    expect(restart).toHaveBeenCalledTimes(1);
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
  });

  it('never arms a second check while one is running', async () => {
    let release!: (busy: boolean) => void;
    const { idle, timers, restart, fire } = harness(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    idle.supersede(['a', 'b', 'c']);
    await fire();
    idle.poke();
    expect(timers.filter((timer) => !timer.cancelled)).toHaveLength(0);
    release(false);
    await new Promise((resolve) => setImmediate(resolve));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('reports a failed busy check and never restarts after dispose', async () => {
    const failing = harness(async () => {
      throw new Error('boom');
    });
    failing.idle.supersede(['a', 'b', 'c']);
    await failing.fire();
    expect(failing.onError).toHaveBeenCalled();
    expect(failing.restart).not.toHaveBeenCalled();
    const disposed = harness();
    disposed.idle.supersede(['a', 'b', 'c']);
    disposed.idle.dispose();
    disposed.idle.dispose();
    await disposed.fire();
    expect(disposed.restart).not.toHaveBeenCalled();
  });

  it('times out a hung busy check, ignores its late idle result, and retries without forcing restart', async () => {
    vi.useFakeTimers();
    try {
      let release!: (busy: boolean) => void;
      const busy = vi
        .fn()
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              release = resolve;
            }),
        )
        .mockResolvedValue(true);
      const restart = vi.fn();
      const onBlocked = vi.fn();
      const idle = createIdleRestart({
        busy,
        restart,
        onBlocked,
        onError: vi.fn(),
        limit: 1,
        debounceMs: 100,
        busyTimeoutMs: 50,
      });
      idle.supersede(['old']);
      await vi.advanceTimersByTimeAsync(100);
      await vi.advanceTimersByTimeAsync(50);
      expect(onBlocked).toHaveBeenCalledWith('timeout', 150);
      expect(restart).not.toHaveBeenCalled();
      release(false);
      await vi.advanceTimersByTimeAsync(100);
      expect(busy).toHaveBeenCalledTimes(2);
      expect(restart).not.toHaveBeenCalled();
      idle.dispose();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses real unref timers by default', () => {
    vi.useFakeTimers();
    try {
      const restart = vi.fn();
      const idle = createIdleRestart({ busy: async () => false, restart, onError: vi.fn(), limit: 1 });
      idle.supersede(['a']);
      idle.dispose();
      vi.runAllTimers();
      expect(restart).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('recycle file', () => {
  const directories: string[] = [];
  const temp = () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-recycle-'));
    directories.push(directory);
    return directory;
  };
  afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  it('distinguishes unfinished work from an open idle session', () => {
    expect(hasUnfinishedWork({ phase: 'idle', backgroundWorkActive: null })).toBe(false);
    expect(hasUnfinishedWork({})).toBe(false);
    for (const phase of ['turn', 'retry', 'compaction'] as const) expect(hasUnfinishedWork({ phase })).toBe(true);
    expect(hasUnfinishedWork({ phase: 'idle', pendingMessageCount: 1 })).toBe(true);
    expect(hasUnfinishedWork({ phase: 'idle', backgroundWorkActive: true })).toBe(true);
  });

  it('does not mistake a legacy list of open sessions for unfinished work', async () => {
    const directory = temp();
    fs.writeFileSync(path.join(directory, 'recycle.json'), JSON.stringify({ kind: 'live', sessionIds: ['idle'] }));
    expect((await readRecycleState(directory))?.sessionIds).toEqual([]);
  });

  it('writes the unfinished session ids, reopens exactly those, then deletes the file', async () => {
    const directory = temp();
    await writeRecycleFile(path.join(directory, 'server'), ['s1', 's2']);
    const server = path.join(directory, 'server');
    expect(await readRecycleFile(server)).toEqual(['s1', 's2']);
    const reopen = vi.fn(async (id: string) => {
      if (id === 's2') throw new Error('locked');
    });
    const onError = vi.fn();
    await expect(reopenRecycledSessions(server, reopen, onError)).resolves.toEqual(['s1']);
    expect(reopen.mock.calls.map(([id]) => id)).toEqual(['s1', 's2']);
    expect(onError).toHaveBeenCalledWith('s2', expect.any(Error));
    expect(fs.existsSync(path.join(server, RECYCLE_FILE))).toBe(false);
  });

  it('overlaps bounded reopens but returns successes in file order', async () => {
    const directory = temp();
    await writeRecycleFile(directory, ['slow', 'bad', 'fast']);
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const onError = vi.fn();
    const reopened = await reopenRecycledSessions(
      directory,
      async (id) => {
        if (id === 'slow') await blocked;
        if (id === 'bad') throw new Error('locked');
        if (id === 'fast') release();
      },
      onError,
      { concurrency: 2 },
    );
    expect(reopened).toEqual(['slow', 'fast']);
    expect(onError).toHaveBeenCalledWith('bad', expect.any(Error));
    expect(fs.existsSync(path.join(directory, RECYCLE_FILE))).toBe(false);
  });

  it('reopens nothing after a crash, which writes no file', async () => {
    const directory = temp();
    const reopen = vi.fn(async () => {});
    await expect(reopenRecycledSessions(directory, reopen, vi.fn())).resolves.toEqual([]);
    expect(reopen).not.toHaveBeenCalled();
  });

  it('retains live intent during serial recovery and ignores extra tunnel fields', async () => {
    const directory = temp();
    await writeRecycleFile(directory, ['s1', 's2'], {
      kind: 'live',
      crashRestores: [100],
      tunnel: { hostname: 'po.example', closesAt: 900 },
    });
    const state = await readRecycleState(directory);
    expect(state).toEqual({
      sessionIds: ['s1', 's2'],
      kind: 'live',
      crashRestores: [100],
      tunnel: { hostname: 'po.example', closesAt: 900 },
    });
    let active = 0;
    await reopenRecycledSessions(
      directory,
      async () => {
        expect(++active).toBe(1);
        await Promise.resolve();
        active--;
      },
      vi.fn(),
      { removeAfter: false },
    );
    expect(await readRecycleState(directory)).toEqual(state);
    fs.writeFileSync(
      path.join(directory, RECYCLE_FILE),
      JSON.stringify({ sessionIds: ['s1'], tunnel: { hostname: 'po.example', token: 'secret' } }),
    );
    expect((await readRecycleState(directory))?.tunnel).toEqual({ hostname: 'po.example' });
  });

  it('reports unreadable tunnel intent without exposing it or retrying restore', async () => {
    const directory = temp();
    const notice = vi.fn();
    fs.writeFileSync(path.join(directory, TUNNEL_INTENT_FILE), 'secret.example');
    expect(await takeTunnelIntent(directory, notice)).toBeUndefined();
    expect(await takeTunnelIntent(directory, notice)).toBeUndefined();
    expect(notice.mock.calls).toEqual([['Could not read saved tunnel intent; skipping restore.']]);
  });

  it('keeps a named tunnel intent through a normal stop and consumes it once', async () => {
    const directory = temp();
    await keepTunnelIntent(directory, { hostname: 'po.example', closesAt: 900 });
    expect(await takeTunnelIntent(directory)).toEqual({ hostname: 'po.example', closesAt: 900 });
    expect(await takeTunnelIntent(directory)).toBeUndefined();
    await keepTunnelIntent(directory, { hostname: 'po.example' });
    await keepTunnelIntent(directory, undefined);
    expect(await takeTunnelIntent(directory)).toBeUndefined();
  });

  it('keeps the relay mark for one link until it is switched off, through any number of starts', async () => {
    const directory = temp();
    const link = 'a'.repeat(64);
    expect(await relayIntentKept(directory)).toBeUndefined();
    await keepRelayIntent(directory, { link, grantEpoch: '9' });
    expect(await relayIntentKept(directory)).toEqual({ link, grantEpoch: '9' });
    expect(await relayIntentKept(directory)).toEqual({ link, grantEpoch: '9' });
    await keepRelayIntent(directory, undefined);
    expect(await relayIntentKept(directory)).toBeUndefined();
  });

  it('reads a mark from before links were recorded as naming no link, so it never restores', async () => {
    const directory = temp();
    fs.writeFileSync(path.join(directory, RELAY_INTENT_FILE), '{"on":true}\n');
    expect(await relayIntentKept(directory)).toBeUndefined();
    fs.writeFileSync(path.join(directory, RELAY_INTENT_FILE), 'not json');
    expect(await relayIntentKept(directory)).toBeUndefined();
    fs.writeFileSync(path.join(directory, RELAY_INTENT_FILE), JSON.stringify({ on: true, link: 'a'.repeat(64) }));
    expect(await relayIntentKept(directory)).toBeUndefined();
    expect(fs.existsSync(path.join(directory, RELAY_INTENT_FILE))).toBe(false);
    // A link without `on: true` is not a switched-on relay, whatever wrote it.
    fs.writeFileSync(path.join(directory, RELAY_INTENT_FILE), JSON.stringify({ on: false, link: 'a'.repeat(64) }));
    expect(await relayIntentKept(directory)).toBeUndefined();
    fs.writeFileSync(path.join(directory, RELAY_INTENT_FILE), 'null');
    expect(await relayIntentKept(directory)).toBeUndefined();
  });

  it('allows two crash restores in 15 minutes, then leaves sessions dormant', () => {
    const now = 2_000_000;
    const first = prepareSessionRestore(
      { sessionIds: ['s1'], kind: 'live', crashRestores: [now - 900_000, now + 1] },
      now,
    );
    expect(first).toEqual({ sessionIds: ['s1'], crashRestores: [now], blocked: false });
    const second = prepareSessionRestore({ ...first, kind: 'live' }, now + 1);
    expect(second.blocked).toBe(false);
    expect(second.crashRestores).toEqual([now, now + 1]);
    const third = prepareSessionRestore({ ...second, kind: 'live' }, now + 2);
    expect(third.blocked).toBe(true);
    expect(third.sessionIds).toEqual([]);
    expect(
      prepareSessionRestore({ sessionIds: ['s1'], crashRestores: third.crashRestores }, now + 3).sessionIds,
    ).toEqual(['s1']);
    expect(
      prepareSessionRestore({ sessionIds: ['s1'], kind: 'live', crashRestores: third.crashRestores }, now + 900_001)
        .blocked,
    ).toBe(false);
  });

  it('ignores a malformed file', async () => {
    const directory = temp();
    fs.writeFileSync(
      path.join(directory, RECYCLE_FILE),
      JSON.stringify({ unfinishedOnly: true, sessionIds: ['ok', 3] }),
    );
    expect(await readRecycleFile(directory)).toEqual(['ok']);
    fs.writeFileSync(path.join(directory, RECYCLE_FILE), 'null');
    expect(await readRecycleFile(directory)).toEqual([]);
  });
});

describe('package reload check superseded URLs', () => {
  it('lists each replaced URL once and nothing on first load or removal', () => {
    const check = createPackageReloadCheck();
    expect(check.diff('g', [{ module: 'm', url: 'u1' }]).superseded).toEqual([]);
    check.commit('g', [
      { module: 'm', url: 'u1' },
      { module: 'n', url: 'v1' },
    ]);
    expect(check.diff('g', [{ module: 'm', url: 'u2' }]).superseded).toEqual(['u1']);
  });
});

describe('holdsRestart', () => {
  const runner = (status?: string) => ({
    provider: 'po-runner',
    id: 'r1',
    sessionId: 's1',
    ...(status === undefined ? {} : { status }),
  });

  it('reports fixed blocker categories without exposing provider details', () => {
    expect(backgroundRestartBlocker({ items: [runner('running')], errors: [] })).toBe('runner');
    expect(backgroundRestartBlocker({ items: [{ ...runner(), provider: 'team-direct-runs' }], errors: [] })).toBe(
      'team_task',
    );
    expect(backgroundRestartBlocker({ items: [], errors: [{ provider: 'po-task', message: 'secret' }] })).toBe(
      'provider_error',
    );
    expect(backgroundRestartBlocker({ items: [runner('exited')], errors: [] })).toBeUndefined();
  });

  it('blocks on a running runner item and not on none', () => {
    expect(holdsRestart({ items: [runner('running')], errors: [] })).toBe(true);
    // A restart would kill a dev server or watcher under a session that stays.
    expect(holdsRestart({ items: [runner('service')], errors: [] })).toBe(true);
    expect(holdsRestart({ items: [], errors: [] })).toBe(false);
  });

  it('ignores finished runners and non-blocking providers, and fails closed', () => {
    expect(holdsRestart({ items: [runner('exited')], errors: [] })).toBe(false);
    expect(holdsRestart({ items: [{ ...runner(), provider: 'po-workflow' }], errors: [] })).toBe(false);
    expect(holdsRestart({ items: [runner()], errors: [] })).toBe(true);
    expect(holdsRestart({ items: [{ ...runner(), provider: 'po-task' }], errors: [] })).toBe(true);
    expect(holdsRestart({ items: [], errors: [{ provider: 'po-runner', message: 'x' }] })).toBe(true);
  });
});

describe('testIdleRestartOverrides', () => {
  it('returns nothing when the test-only variables are unset or empty', () => {
    expect(testIdleRestartOverrides({})).toEqual({});
    expect(
      testIdleRestartOverrides({ [TEST_IDLE_RESTART_LIMIT_ENV]: '', [TEST_IDLE_RESTART_DEBOUNCE_ENV]: '' }),
    ).toEqual({});
  });

  it('parses a lowered limit and debounce', () => {
    expect(
      testIdleRestartOverrides({ [TEST_IDLE_RESTART_LIMIT_ENV]: '1', [TEST_IDLE_RESTART_DEBOUNCE_ENV]: '0' }),
    ).toEqual({ limit: 1, debounceMs: 0 });
  });

  it.each([
    [TEST_IDLE_RESTART_LIMIT_ENV, '0'],
    [TEST_IDLE_RESTART_LIMIT_ENV, 'abc'],
    [TEST_IDLE_RESTART_DEBOUNCE_ENV, '-1'],
    [TEST_IDLE_RESTART_DEBOUNCE_ENV, '1.5'],
  ])('rejects %s=%s', (name, value) => {
    expect(() => testIdleRestartOverrides({ [name]: value })).toThrow(name);
  });
});

it('bounds URL metadata FIFO without losing restart pressure above the cap', () => {
  const idle = createIdleRestart({
    busy: async () => true,
    restart: vi.fn(),
    onError: vi.fn(),
    limit: SUPERSEDED_FIFO_CAP + 2,
  });
  idle.supersede(Array.from({ length: SUPERSEDED_FIFO_CAP }, (_, i) => String(i)));
  idle.supersede(['0', 'new', '1']);
  expect(idle.overflowCount()).toBe(1);
  expect(idle.pending()).toBe(false);
  idle.supersede(['0']);
  expect(idle.overflowCount()).toBe(2);
  expect(idle.supersededCount()).toBe(SUPERSEDED_FIFO_CAP);
  expect(idle.pending()).toBe(true);
  idle.dispose();
});

it('coalesces 1,000 supersessions during a single busy check and releases timers on disposal', async () => {
  vi.useFakeTimers();
  let release!: (busy: boolean) => void;
  const held = new Promise<boolean>((resolve) => {
    release = resolve;
  });
  const busy = vi.fn(() => held);
  const restart = vi.fn();
  const idle = createIdleRestart({ busy, restart, onError: vi.fn(), limit: 1, debounceMs: 1 });
  try {
    idle.supersede(['0']);
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 1; i < 1_000; i++) idle.supersede([String(i)]);
    expect(idle.supersededCount()).toBe(SUPERSEDED_FIFO_CAP);
    expect(idle.overflowCount()).toBe(1_000 - SUPERSEDED_FIFO_CAP);
    expect(busy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(1);
    release(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(restart).not.toHaveBeenCalled();
    expect(idle.pending()).toBe(true);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    idle.dispose();
    const remaining = vi.getTimerCount();
    vi.useRealTimers();
    expect(remaining).toBe(0);
  }
});
