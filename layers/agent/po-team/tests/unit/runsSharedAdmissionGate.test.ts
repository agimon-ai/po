import { describe, expect, it } from 'vitest';

import { AdmissionGate } from '../../src/services/admissionGate';
import { TeamHostAdmission } from '../../src/services/teamRuntime';
import { TEST_SESSION_SCOPE } from '../support/sessionScope';

/** Live children whose lifetime the test controls, standing in for real processes. */
class FakeChildren {
  private live = new Set<number>();
  private next = 1;
  maxObserved = 0;

  start(): number {
    const id = this.next;
    this.next += 1;
    this.live.add(id);
    this.maxObserved = Math.max(this.maxObserved, this.live.size);
    return id;
  }

  exitOldest(): void {
    const oldest = this.live.values().next();
    if (!oldest.done) this.live.delete(oldest.value);
  }

  count(): number {
    return this.live.size;
  }
}

describe('AdmissionGate', () => {
  it('shares reservations across roots only within the same host', async () => {
    const host = new TeamHostAdmission(1);
    const gate = (hostCap: TeamHostAdmission) => new AdmissionGate({ hostCap, countLiveRuns: () => 0 });
    const request = { sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 };
    const first = await gate(host).admit(request);
    const sibling = gate(host);
    await expect(sibling.admit(request)).rejects.toThrow();
    (await gate(new TeamHostAdmission(1)).admit(request)).release();
    first.release();
    first.release();
    expect(host.reserved).toBe(0);
    (await sibling.admit(request)).release();
  });
  it('cancels a queued admission without waiting for earlier work or leaking a reservation', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let checks = 0;
    const gate = new AdmissionGate({
      countLiveRuns: async () => {
        if (checks++ === 0) await blocked;
        return 0;
      },
    });
    const first = gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 1000 });
    const controller = new AbortController();
    const cancelled = gate.admit({
      sessionScope: TEST_SESSION_SCOPE,
      maxLiveRuns: 1,
      timeoutMs: 1000,
      signal: controller.signal,
    });
    controller.abort(new Error('parent stopped'));
    await expect(cancelled).rejects.toThrow('parent stopped');
    release();
    (await first).release();
    const next = await gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 });
    next.release();
  });

  it('releases an admission cancelled after reservation but before delivery', async () => {
    const controller = new AbortController();
    const gate = new AdmissionGate({ countLiveRuns: () => 0 });
    const pending = gate.admit({
      sessionScope: TEST_SESSION_SCOPE,
      maxLiveRuns: 1,
      timeoutMs: 1000,
      signal: controller.signal,
    });
    // The first two microtasks enter admission and reserve a slot before its outer promise delivers it.
    await Promise.resolve();
    await Promise.resolve();
    controller.abort(new Error('cancelled at delivery'));
    await expect(pending).rejects.toThrow('cancelled at delivery');
    const next = await gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 });
    next.release();
  });

  it('admits while below the ceiling and returns the slot on release', async () => {
    const gate = new AdmissionGate({ countLiveRuns: () => 0, wait: async () => {} });

    const ticket = await gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 });
    // A second admission with the first still held has no slot and no time to wait for one.
    await expect(gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 })).rejects.toThrow(
      /No child slot became available/,
    );

    ticket.release();
    await expect(gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 })).resolves.toBeDefined();
  });

  it('never lets concurrent callers exceed the global ceiling', async () => {
    const children = new FakeChildren();
    const gate = new AdmissionGate({
      countLiveRuns: () => children.count(),
      // Every wait frees one child, so the queue drains deterministically.
      wait: async () => children.exitOldest(),
    });

    async function spawnBatch(size: number): Promise<void> {
      await Promise.all(
        Array.from({ length: size }, async () => {
          const ticket = await gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 3, timeoutMs: 10_000 });
          children.start();
          ticket.release();
        }),
      );
    }

    // Four concurrent calls of four children each: the old per-call bound
    // would have allowed all sixteen to be alive at once.
    await Promise.all([spawnBatch(4), spawnBatch(4), spawnBatch(4), spawnBatch(4)]);

    expect(children.maxObserved).toBeLessThanOrEqual(3);
  });

  it('reports a wait and a timeout so saturation is observable', async () => {
    const events: string[] = [];
    const gate = new AdmissionGate({
      countLiveRuns: () => 2,
      wait: async () => {},
      now: () => 0,
    });

    await expect(
      gate.admit({
        sessionScope: TEST_SESSION_SCOPE,
        maxLiveRuns: 2,
        timeoutMs: 0,
        report: (event) => events.push(event),
      }),
    ).rejects.toThrow('raise parallel.maxLiveRuns');

    expect(events).toEqual(['po_team.admission_wait', 'po_team.admission_timeout']);
  });

  it('waits on its own timer when no sleep is injected', async () => {
    // Saturated on the first check only, so the gate has to sleep once.
    let counts = 0;
    const gate = new AdmissionGate({
      countLiveRuns: () => (counts++ === 0 ? 1 : 0),
      pollIntervalMs: 1,
    });

    await expect(
      gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 5_000 }),
    ).resolves.toBeDefined();
  });

  it('keeps serving the queue after a refused admission ahead of it', async () => {
    // Saturated for the first admission only, so the second one queues behind a refusal.
    let counts = 0;
    const gate = new AdmissionGate({
      countLiveRuns: () => (counts++ === 0 ? 1 : 0),
      wait: async () => {},
      now: () => 0,
    });

    const refused = gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 });
    const queued = gate.admit({ sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1, timeoutMs: 0 });

    await expect(refused).rejects.toThrow(/No child slot became available/);
    await expect(queued).resolves.toBeDefined();
  });

  it('does not report a wait when a slot is free immediately', async () => {
    const events: string[] = [];
    const gate = new AdmissionGate({ countLiveRuns: () => 0, wait: async () => {} });

    await gate.admit({
      sessionScope: TEST_SESSION_SCOPE,
      maxLiveRuns: 4,
      timeoutMs: 0,
      report: (event) => events.push(event),
    });

    expect(events).toEqual([]);
  });
});

import { AsyncJobTracker } from '../../src/services/asyncJobTracker';
import { runWithConcurrency } from '../../src/services/runWithConcurrency';

it('measures warmed team fan-out, scans, admission wakeups and cancellation', async () => {
  const tracker = new AsyncJobTracker();
  const session = TEST_SESSION_SCOPE.rootSessionId;
  const jobs = tracker.forSession(session, TEST_SESSION_SCOPE);
  for (let i = 0; i < 1000; i++) jobs.track(String(i));
  const samples: Record<string, number[]> = {};
  for (let i = -4; i < 30; i++) {
    const record = (key: string, value: number) => {
      if (i >= 0) (samples[key] ??= []).push(value);
    };
    const start = performance.now();
    const results = await runWithConcurrency(
      Array.from({ length: 12 }, (_, j) => async () => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return j;
      }),
      4,
    );
    record('fanout', performance.now() - start);
    expect(results).toHaveLength(12);
    const scan = performance.now();
    let total = 0;
    for (let j = 0; j < 100; j++) total += tracker.countLiveJobs();
    record('scan', performance.now() - scan);
    expect(total).toBe(100000);
    let reads = 0;
    const options = {
      countLiveRuns: () => {
        reads++;
        return tracker.countLiveJobs();
      },
      pollIntervalMs: 10,
      subscribe: (listener: () => void) => tracker.subscribe(session, listener),
    };
    const gate = new AdmissionGate(options);
    const request = { sessionScope: TEST_SESSION_SCOPE, maxLiveRuns: 1000, timeoutMs: 1000 };
    const pending = gate.admit(request);
    await new Promise((resolve) => setTimeout(resolve, 23));
    const free = performance.now();
    jobs.untrack('0');
    (await pending).release();
    record('free', performance.now() - free);
    record('reads', reads);
    jobs.track('0');
    const controller = new AbortController();
    const cancelled = gate.admit({ ...request, signal: controller.signal });
    await new Promise((resolve) => setTimeout(resolve, 1));
    const cancel = performance.now();
    controller.abort(new Error('stop'));
    const reason: unknown = await cancelled.catch((error: unknown) => error);
    record('cancel', performance.now() - cancel);
    expect(reason).toMatchObject({ message: 'stop' });
  }
  tracker.stop();
  for (const [name, values] of Object.entries(samples)) {
    values.sort((a, b) => a - b);
    console.info(name, values[14], values[28]);
  }
});
