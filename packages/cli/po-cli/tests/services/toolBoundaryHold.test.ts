import { holdsSettledSession, PO_LIVE_CALL_WORK_PROVIDER } from '@agimon-ai/po-core/backgroundWork';
import { Effect, Latch } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import {
  holdAtToolBoundaries,
  holdsPackageReload,
  publishAtToolBoundary,
  publishScopeMutation,
  runWithToolBoundaryOwnership,
  type ToolBoundaryRuntime,
} from '../../src/builders/server/toolBoundaryHold';
import { PackageReloadDeferredError } from '../../src/dataTypes/toolBoundaryHoldErrors';

/** A session whose tool round ends when `finishRound` is called, like the direct harness's boundary queue. */
function session(midRound: boolean) {
  const queue: (() => Promise<void>)[] = [];
  let busy = midRound;
  // One drain at a time, as flushToolBoundary does, so boundary work runs strictly in order.
  let draining: Promise<void> | undefined;
  const drain = () =>
    (draining ??= (async () => {
      while (!busy && queue.length) await queue.shift()!();
    })().finally(() => {
      draining = undefined;
    }));
  const runtime: ToolBoundaryRuntime = {
    sessionId: 'session',
    runAtToolBoundary: <T>(callback: () => Promise<T>) =>
      new Promise<T>((resolve, reject) => {
        queue.push(() => callback().then(resolve, reject));
        void drain();
      }),
  };
  return {
    runtime,
    finishRound: async () => {
      busy = false;
      await drain();
    },
  };
}

it.each(['po-task', 'team-direct-runs', 'po-codemode-background', 'po-idle-check', 'po-lint'])(
  'defers replacement while %s owns a request or pending result',
  (provider) => {
    const item = { id: 'request', sessionId: 'session', provider };
    expect(holdsPackageReload({ items: [item], errors: [] })).toBe(true);
    expect(holdsPackageReload({ items: [{ ...item, status: 'completed' }], errors: [] })).toBe(true);
    expect(holdsPackageReload({ items: [], errors: [{ provider, message: 'unavailable' }] })).toBe(true);
    expect(holdsPackageReload({ items: [], errors: [] })).toBe(false);
  },
);
it('holds a reload for awaited runner work and result delivery, but not a service or unrelated work', () => {
  const item = { id: 'sequence', sessionId: 'session', provider: 'po-runner' };
  expect(holdsPackageReload({ items: [{ ...item, status: 'running' }], errors: [] })).toBe(true);
  expect(holdsPackageReload({ items: [item], errors: [] })).toBe(true);
  expect(holdsPackageReload({ items: [], errors: [{ provider: 'po-runner', message: 'unavailable' }] })).toBe(true);
  expect(
    holdsPackageReload({
      items: [
        { ...item, status: 'service' },
        { ...item, provider: 'other' },
      ],
      errors: [],
    }),
  ).toBe(false);
  expect(holdsPackageReload({ items: [], errors: [] })).toBe(false);
});

it('holds a reload while a live call runs, without keeping the session unsettled', () => {
  const call = { id: 'live-call', sessionId: 'session', provider: PO_LIVE_CALL_WORK_PROVIDER };
  expect(holdsPackageReload({ items: [call], errors: [] })).toBe(true);
  expect(holdsSettledSession(call)).toBe(false);
});

describe('holdAtToolBoundaries', () => {
  it('swaps shared packages only after every session reaches its tool boundary', async () => {
    const idle = session(false);
    const busy = session(true);
    const mutate = vi.fn(async () => 'applied');
    const result = holdAtToolBoundaries([idle.runtime, busy.runtime], mutate, { timeoutMs: 10_000 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mutate).not.toHaveBeenCalled();
    void busy.finishRound();
    await expect(result).resolves.toBe('applied');
    expect(mutate).toHaveBeenCalledOnce();
  });

  it('keeps sessions parked until the swap ends, and releases them when it fails', async () => {
    const one = session(false);
    let resumed = false;
    const failed = holdAtToolBoundaries(
      [one.runtime],
      async () => {
        // The session's next boundary work waits behind the hold.
        void one.runtime.runAtToolBoundary(async () => {
          resumed = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(resumed).toBe(false);
        throw new Error('install failed');
      },
      { timeoutMs: 10_000 },
    );
    await expect(failed).rejects.toThrow('install failed');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resumed).toBe(true);
  });

  it('releases parked sessions without swapping and requests a fresh check after the last busy round', async () => {
    const idle = session(false);
    const first = session(true);
    const last = session(true);
    const onTimeout = vi.fn();
    const onReadyAfterTimeout = vi.fn();
    const mutate = vi.fn(async () => 'applied');
    const runtimes = [idle.runtime, first.runtime, last.runtime];
    await expect(
      holdAtToolBoundaries(runtimes, mutate, { timeoutMs: 5, onTimeout, onReadyAfterTimeout }),
    ).rejects.toThrow(PackageReloadDeferredError);
    expect(onTimeout).toHaveBeenCalledWith(2);
    await expect(idle.runtime.runAtToolBoundary(async () => 'resumed')).resolves.toBe('resumed');
    await first.finishRound();
    expect(onReadyAfterTimeout).not.toHaveBeenCalled();
    await last.finishRound();
    expect(onReadyAfterTimeout).toHaveBeenCalledOnce();
    expect(mutate).not.toHaveBeenCalled();
    await expect(holdAtToolBoundaries(runtimes, mutate, { timeoutMs: 1000 })).resolves.toBe('applied');
    expect(mutate).toHaveBeenCalledOnce();
  });

  it('does not wait for a disposed session', async () => {
    const disposed: ToolBoundaryRuntime = {
      sessionId: 'session',
      runAtToolBoundary: () => Promise.reject(new Error('Direct harness is disposed')),
    };
    const onTimeout = vi.fn();
    await expect(
      holdAtToolBoundaries([disposed], async () => 'applied', { timeoutMs: 10_000, onTimeout }),
    ).resolves.toBe('applied');
    expect(onTimeout).not.toHaveBeenCalled();
  });
});

describe('session publication ownership', () => {
  it('serializes autonomous publications, permits reentry and drains before release', async () => {
    const { runtime } = session(false);
    const events: string[] = [];
    const started = Latch.makeUnsafe(false);
    const release = Latch.makeUnsafe(false);
    const outer = runWithToolBoundaryOwnership(runtime, async () => {
      started.openUnsafe();
      await Effect.runPromise(release.await);
    });
    await Effect.runPromise(started.await);
    const first = publishAtToolBoundary(runtime, async () => {
      events.push('first');
      await publishAtToolBoundary(runtime, async () => events.push('nested'));
      throw new Error('failed');
    });
    const second = publishAtToolBoundary(runtime, async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      events.push('second');
    });
    release.openUnsafe();
    await expect(first).rejects.toThrow('failed');
    await outer;
    expect(events).toEqual(['first', 'nested', 'second']);
    await second;
  });

  it('publishes across parked sessions and queues outside a hold', async () => {
    const a = session(true);
    const b = session(false);
    const work = vi.fn(async () => 'published');
    const queued = publishAtToolBoundary(a.runtime, work);
    expect(work).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await a.finishRound();
    await queued;
    await holdAtToolBoundaries(
      [a.runtime, b.runtime],
      async () => {
        await publishAtToolBoundary(a.runtime, () =>
          publishAtToolBoundary(b.runtime, () => publishAtToolBoundary(a.runtime, work)),
        );
      },
      { timeoutMs: 1000 },
    );
    expect(work).toHaveBeenCalledTimes(2);
  });
});

it('drains detached nested publication work before the session resumes', async () => {
  const { runtime } = session(false);
  let drained = false;
  await publishAtToolBoundary(runtime, async () => {
    void publishAtToolBoundary(runtime, async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      drained = true;
    });
  });
  expect(drained).toBe(true);
});

it('publishes rollback, lost and withdrawal at the boundary but drops stale reports', async () => {
  const { runtime, finishRound } = session(true);
  const rollback = {
    packageName: 'rollback',
    status: 'installed',
    generation: 3,
    effectiveBuildIdentity: 'old',
    effectiveSnapshotRoot: null,
  } as const;
  const disabled = { generation: null, effectiveBuildIdentity: null, effectiveSnapshotRoot: null };
  const lost = { ...disabled, packageName: 'lost', status: 'failed_lost', previous: 'lost', reason: 'failed' } as const;
  const withdrawn = { ...disabled, packageName: 'withdrawn', status: 'withdrawn' } as const;
  const fresh = [rollback, lost, withdrawn];
  const publish = vi.fn(async () => undefined);
  const done = publishScopeMutation(
    runtime,
    () => ({ outcomes: () => fresh }),
    [...fresh, { ...rollback, generation: 2 }],
    publish,
  );
  expect(publish).not.toHaveBeenCalled();
  await Promise.resolve();
  await finishRound();
  await done;
  expect(publish).toHaveBeenCalledWith(fresh);
});
