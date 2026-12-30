import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import {
  COMPUTER_IDLE_MS,
  COMPUTER_MAX_RUN_MS,
  createComputerEgress,
  GATEWAY_TRUST_ENV,
  SessionComputer,
  type ComputerLogEvent,
  type ComputerRuntime,
} from '../src/composition/computer';
import { DoDeadlines } from '../src/composition/doDeadlines';
import { DoExecutionEnv } from '../src/composition/platform';
import { testSupervisor } from './computer/supervisor';
import { fileFixture } from './support/fileFixture';

type Event = { name: 'stdout' | 'stderr'; value: string } | { name: 'exit'; code: number };

/** A command that emits `events`, or hangs until killed when `hang` is set. */
function fakeRuntime(script: (source: string) => { events: Event[]; hang?: boolean }) {
  const calls: { source: string; options: unknown }[] = [];
  let active = 0;
  let maxActive = 0;
  const runtime: ComputerRuntime = {
    async exec(source, options) {
      calls.push({ source, options });
      const { events, hang } = script(source);
      active += 1;
      maxActive = Math.max(maxActive, active);
      let fail: (error: Error) => void = () => undefined;
      const stream = new ReadableStream<Event>({
        async start(controller) {
          fail = (error) => controller.error(error);
          for (const event of events) controller.enqueue(event);
          await new Promise((resolve) => setTimeout(resolve, 5));
          if (!hang) {
            active -= 1;
            controller.close();
          }
        },
      });
      return Object.assign(stream, {
        kill: async () => {
          active -= 1;
          fail(new Error('killed'));
        },
      });
    },
  };
  return { runtime, calls, maxActive: () => maxActive };
}

function harness(
  script: Parameters<typeof fakeRuntime>[0],
  account: { used?: number; slotFull?: boolean } = {},
  initialNow = 1_000_000,
) {
  let now = initialNow;
  const store = new Map<string, unknown>();
  const alarms: number[] = [];
  const charged: number[] = [];
  const slots: boolean[] = [];
  const logs: ComputerLogEvent[] = [];
  let destroyed = 0;
  let disconnected = 0;
  let paidUntil = 0;
  const fake = fakeRuntime(script);
  const supervisor = { ...testSupervisor };
  const syncWorkspace = vi.fn(async () => {});
  const destroy = vi.fn(async () => void (destroyed += 1));
  const storage = {
    get: async (key: string) => store.get(key),
    put: async (key: string, value: unknown) => void store.set(key, value),
    delete: async (key: string) => store.delete(key),
    transaction(run: (tx: unknown) => Promise<unknown>) {
      return run(this);
    },
    deleteAlarm: async () => undefined,
    setAlarm: async (at: number | Date) => void alarms.push(Number(at)),
  } as unknown as DurableObjectStorage;
  const deadlines = new DoDeadlines(storage);
  const computer = new SessionComputer({
    supervisor,
    syncWorkspace,
    runtime: fake.runtime,
    disconnect: async () => void (disconnected += 1),
    destroy,
    storage,
    account: {
      reserve: async (_id, until) => {
        until = Math.min(until, (Math.floor(now / 86_400_000) + 1) * 86_400_000);
        const seconds = Math.max(0, Math.ceil((until - Math.max(now, paidUntil)) / 1000));
        const used = (account.used ?? 0) + charged.reduce((a, b) => a + b, 0);
        if (account.slotFull || used + seconds > 7200)
          return {
            ok: false,
            reason: account.slotFull ? 'slot' : 'daily',
            used,
            limit: 7200,
            open: account.slotFull ? 2 : 0,
            openLimit: 2,
            paidUntil: 0,
          };
        if (seconds > 0) charged.push(seconds);
        paidUntil = Math.max(paidUntil, until);
        slots.push(true);
        return { ok: true, used: used + seconds, limit: 7200, open: 1, openLimit: 2, paidUntil };
      },
      seconds: async (seconds) => {
        if (seconds > 0) charged.push(seconds);
        return { used: (account.used ?? 0) + charged.reduce((a, b) => a + b, 0), limit: 7200 };
      },
      slot: async (open) => {
        slots.push(open);
        return { ok: !(open && account.slotFull), open: account.slotFull ? 2 : 1, limit: 2 };
      },
    },
    log: (event) => logs.push(event),
    now: () => now,
  });
  return {
    computer,
    supervisor,
    syncWorkspace,
    destroy,
    store,
    deadlines,
    fake,
    alarms,
    charged,
    slots,
    logs,
    destroyed: () => destroyed,
    disconnected: () => disconnected,
    advance: (ms: number) => void (now += ms),
  };
}

const ok = (exitCode = 0, out = 'hi'): Event[] => [
  { name: 'stdout', value: out },
  { name: 'stderr', value: 'warn' },
  { name: 'exit', code: exitCode },
];

describe('SessionComputer', () => {
  it('refuses unapproved commands, caller environment and refused leases before metering or boot', async () => {
    const h = harness(() => ({ events: ok() }));
    h.supervisor.authorizeCommand = (command, cwd) => command === 'true' && cwd === '/workspace';
    const begin = vi.fn(async () => {
      throw new Error('denied');
    });
    h.supervisor.begin = begin;
    expect(h.computer.authorizeCommand('true', '/other', 'workflow')).toBe(false);
    expect((await h.computer.exec('true; false', undefined, BACKGROUND_CONTEXT)).ok).toBe(false);
    expect((await h.computer.exec('true', { env: { TOKEN: 'SECRET' } }, BACKGROUND_CONTEXT)).ok).toBe(false);
    expect(begin).not.toHaveBeenCalled();
    expect((await h.computer.exec('true', undefined, BACKGROUND_CONTEXT)).ok).toBe(false);
    expect(begin).toHaveBeenCalledOnce();
    expect(h.slots).toEqual([]);
    expect(h.fake.calls).toEqual([]);
    expect(JSON.stringify(h.logs)).not.toContain('SECRET');
  });

  it('streams to the lease, syncs and finishes in order', async () => {
    const h = harness(() => ({ events: ok(3) }));
    const output = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    h.supervisor.begin = async (...args) => ({ ...(await testSupervisor.begin(...args)), output, finish });
    await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(output.mock.calls).toEqual([
      ['stdout', 'hi'],
      ['stderr', 'warn'],
    ]);
    expect(finish).toHaveBeenCalledWith(3);
    expect(finish).toHaveBeenCalledAfter(h.syncWorkspace);
  });

  it('stops on lease cancellation instead of paying for another window', async () => {
    const h = harness(() => ({ events: [], hang: true }));
    const fail = vi.fn(async () => {});
    h.supervisor.begin = async (...args) => ({
      ...(await testSupervisor.begin(...args)),
      heartbeat: async () => false,
      fail,
    });
    const running = h.computer.exec('sleep', undefined, BACKGROUND_CONTEXT);
    await expect.poll(() => h.fake.calls.length).toBe(1);
    h.advance(30_000);
    await h.computer.alarm();
    expect((await running).ok).toBe(false);
    expect(fail).toHaveBeenCalledWith(true);
    expect(h.slots).toEqual([true, false]);
    expect(h.destroyed()).toBe(1);
  });

  it.each(['alarm', 'admission'])('retries orphan destruction before renewal or reuse on %s', async (path) => {
    const h = harness(() => ({ events: ok() }));
    h.store.set('po-computer', {
      startedAt: 990_000,
      active: true,
      generation: 'lost',
      chargedUntil: 1_200_000,
      lastEnd: 990_000,
    });
    await h.deadlines.set('computer', 1_000_000);
    h.destroy.mockRejectedValueOnce(new Error('retry'));
    await expect(h.computer.alarm()).rejects.toThrow('retry');
    expect(h.slots).toEqual([]);
    if (path === 'alarm') await h.computer.alarm();
    else await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(h.destroyed()).toBe(1);
    expect(h.slots[0]).toBe(false);
    expect(h.syncWorkspace).toHaveBeenCalled();
    expect(h.fake.calls.length).toBe(path === 'alarm' ? 0 : 1);
  });

  it('preserves sibling deadlines when stopping a computer', async () => {
    const h = harness(() => ({ events: ok() }));
    await h.deadlines.reconcile({ computer: 10, 'subagent-expiry': 20 });
    await h.computer.alarm();
    expect(h.alarms.at(-1)).toBe(20);
  });

  it('streams output in order, returns the exit code and quotes argv commands', async () => {
    const h = harness(() => ({ events: ok(3) }));
    const seen: string[] = [];
    const result = await h.computer.exec(
      ['echo', "it's"],
      {
        cwd: '/workspace/app',
        onOutput: (text, _context, info) => seen.push(`${info.stream}:${text}`),
      },
      BACKGROUND_CONTEXT,
    );
    expect(result).toEqual({ ok: true, value: { exitCode: 3 } });
    expect(seen).toEqual(['stdout:hi', 'stderr:warn']);
    expect(h.fake.calls[0]).toEqual({
      source: `'echo' 'it'\\''s'`,
      options: { encoding: 'utf8', cwd: '/workspace/app', env: { ...GATEWAY_TRUST_ENV } },
    });
  });

  it('runs one command at a time', async () => {
    const h = harness(() => ({ events: ok() }));
    await Promise.all([1, 2, 3].map((n) => h.computer.exec(`echo ${n}`, undefined, BACKGROUND_CONTEXT)));
    expect(h.fake.calls.map((call) => call.source)).toEqual(['echo 1', 'echo 2', 'echo 3']);
    expect(h.fake.maxActive()).toBe(1);
  });

  it('kills a command at its timeout and on abort', async () => {
    const h = harness(() => ({ events: [{ name: 'stdout', value: 'partial' }], hang: true }));
    const timedOut = await h.computer.exec('sleep 99', { timeout: 0.05 }, BACKGROUND_CONTEXT);
    expect(timedOut.ok ? 'ok' : timedOut.error.code).toBe('timeout');
    const controller = new AbortController();
    const running = h.computer.exec('sleep 99', undefined, withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
    setTimeout(() => controller.abort(), 20);
    const aborted = await running;
    expect(aborted.ok ? 'ok' : aborted.error.code).toBe('aborted');
  });

  it('prepays five minutes, holds the slot, and arms the idle stop after each command', async () => {
    const h = harness(() => ({ events: ok() }));
    await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(h.charged).toEqual([COMPUTER_IDLE_MS / 1000]);
    expect(h.slots).toEqual([true, true]);
    expect(h.alarms).toEqual([1_000_000 + COMPUTER_IDLE_MS, 1_000_000 + 30_000, 1_000_000 + COMPUTER_IDLE_MS]);
    h.advance(60_000);
    await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(h.charged).toEqual([COMPUTER_IDLE_MS / 1000, 60]);
  });

  it('the alarm stops an idle container, frees the slot, and a new command reconnects', async () => {
    const h = harness(() => ({ events: ok() }));
    await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    h.advance(COMPUTER_IDLE_MS - 1);
    await h.computer.alarm();
    expect(h.destroyed()).toBe(0);
    h.advance(1);
    await h.computer.alarm();
    expect([h.disconnected(), h.destroyed()]).toEqual([1, 1]);
    expect(h.slots.at(-1)).toBe(false);
    await h.computer.alarm();
    expect(h.destroyed()).toBe(1);
    await h.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(h.fake.calls).toHaveLength(2);
    expect(h.slots.at(-1)).toBe(true);
  });

  it('arms before the first command ends and stops a busy container at its two-hour limit', async () => {
    const h = harness(() => ({ events: [], hang: true }));
    const running = h.computer.exec('sleep', undefined, BACKGROUND_CONTEXT);
    await expect.poll(() => h.fake.calls.length).toBe(1);
    expect(h.alarms).toContain(1_000_000 + COMPUTER_IDLE_MS);
    h.advance(COMPUTER_MAX_RUN_MS);
    await h.computer.alarm();
    await running;
    expect(h.destroyed()).toBe(1);
    expect(h.slots.at(-1)).toBe(false);
    expect(h.logs.at(-1)).toMatchObject({ event: 'computer.stopped', reason: 'limit' });
  });

  it('renews a busy command, then stops on exhaustion without resurrecting the slot', async () => {
    const h = harness(() => ({ events: [], hang: true }), { used: 6840 });
    const running = h.computer.exec('sleep', undefined, BACKGROUND_CONTEXT);
    await expect.poll(() => h.fake.calls.length).toBe(1);
    h.advance(60_000);
    await h.computer.alarm();
    expect(h.charged).toEqual([300, 60]);
    h.advance(60_000);
    await h.computer.alarm();
    await running;
    expect(h.destroyed()).toBe(1);
    expect(h.slots).toEqual([true, true, false]);
    expect(h.logs.at(-1)).toMatchObject({ reason: 'allowance' });
  });

  it.each([false, true])('renews at UTC midnight without rearming a past deadline (busy=%s)', async (busy) => {
    const midnight = Date.parse('2030-01-03T00:00:00Z');
    const h = harness(() => ({ events: busy ? [] : ok(), hang: busy }), {}, midnight - 60_000);
    const running = h.computer.exec('command', undefined, BACKGROUND_CONTEXT);
    if (busy) await expect.poll(() => h.fake.calls.length).toBe(1);
    else await running;
    expect(h.charged).toEqual([60]);
    expect(h.alarms.at(-1)).toBe(busy ? midnight - 30_000 : midnight);
    h.advance(60_000);
    await h.computer.alarm();
    expect(h.charged).toEqual([60, busy ? 300 : 240]);
    expect(h.alarms.at(-1)).toBeGreaterThan(midnight);
    await h.computer.stop('test');
    await running;
  });

  it('refuses when the account has no free slot or no time left today', async () => {
    const full = harness(() => ({ events: ok() }), { slotFull: true });
    const busy = await full.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(busy.ok ? '' : busy.error.message).toBe(
      '2 of 2 containers are already running on this account. Try again once one stops.',
    );
    const spent = harness(() => ({ events: ok() }), { used: 7200 });
    const late = await spent.computer.exec('true', undefined, BACKGROUND_CONTEXT);
    expect(late.ok ? '' : late.error.message).toMatch(/daily container allowance is used up/u);
    expect([full.fake.calls.length, spent.fake.calls.length, spent.charged]).toEqual([0, 0, []]);
    expect(spent.slots).toEqual([false]);
  });

  it('never logs a command, an environment value or output', async () => {
    const h = harness(() => ({ events: ok(0, 'SECRET-OUTPUT') }));
    await h.computer.exec('echo SECRET-COMMAND', undefined, BACKGROUND_CONTEXT);
    h.advance(COMPUTER_IDLE_MS);
    await h.computer.alarm();
    expect(JSON.stringify(h.logs)).not.toMatch(/SECRET/u);
    expect(h.logs.map((event) => event.event)).toEqual([
      'computer.charged',
      'computer.charged',
      'computer.command',
      'computer.stopped',
    ]);
  });
});

describe('container egress gateway', () => {
  it('refuses Po zone, IP literal, metadata and private hosts, and strips credentials before forwarding', async () => {
    const forwarded: Request[] = [];
    const logs: ComputerLogEvent[] = [];
    const gateway = createComputerEgress(
      ['po.example.com', 'example.com'],
      (event) => logs.push(event),
      async (input) => {
        forwarded.push(input as Request);
        return new Response('upstream', { status: 302, headers: { location: 'http://169.254.169.254/' } });
      },
    );
    for (const url of [
      'https://api.example.com/x',
      'http://169.254.169.254/latest',
      'http://metadata.google.internal/',
      'https://attacker.workers.dev/',
      'https://[::1]/',
    ])
      expect((await gateway.fetch(new Request(url))).status, url).toBe(403);
    const response = await gateway.fetch(
      new Request('https://registry.npmjs.org/left-pad', {
        headers: { authorization: 'Bearer t', 'proxy-authorization': 'Basic p', accept: 'application/json' },
      }),
    );
    expect(response.status).toBe(302);
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]!.redirect).toBe('manual');
    expect([...forwarded[0]!.headers.keys()]).toEqual(['accept']);
    expect(logs.map((event) => event.host)).toEqual([
      'api.example.com',
      '169.254.169.254',
      'metadata.google.internal',
      'attacker.workers.dev',
      '[::1]',
    ]);
  });
});

describe('DoExecutionEnv shell', () => {
  it('keeps shell_unavailable without a container and passes cwd to one', async ({ onTestFinished }) => {
    const { files: store, database } = fileFixture();
    onTestFinished(() => database.close());
    const without = await new DoExecutionEnv(store, '/workspace').exec('ls', undefined, BACKGROUND_CONTEXT);
    expect(without.ok ? '' : without.error.code).toBe('shell_unavailable');
    const h = harness(() => ({ events: ok() }));
    const result = await new DoExecutionEnv(store, '/workspace/app', h.computer).exec(
      'ls',
      undefined,
      BACKGROUND_CONTEXT,
    );
    expect(result).toEqual({ ok: true, value: { exitCode: 0 } });
    expect(h.fake.calls[0]?.options).toEqual({ encoding: 'utf8', cwd: '/workspace/app', env: GATEWAY_TRUST_ENV });
  });
});
