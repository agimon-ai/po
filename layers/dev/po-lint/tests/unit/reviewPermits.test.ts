import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { createReviewLimiter, withReviewPermits } from '../../src/services/reviewLimiter';

function limiter(limit: number) {
  const permits = createReviewLimiter();
  permits.register('session', limit);
  return permits;
}

const signal = () => new AbortController().signal;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe.each(['standalone', 'host'])('%s review permits', (mode) => {
  const invocation = mode === 'host' ? { runExit: Effect.runPromiseExit } : undefined;
  it('overlaps across workspaces but respects both caps and FIFO order', async () => {
    const local = limiter(1);
    const other = limiter(2);
    const host = limiter(2);
    const starts: string[] = [];
    const gates = Array.from({ length: 4 }, () => deferred<string>());
    const calls = [local, local, other, other].map((workspace, index) =>
      withReviewPermits(
        workspace,
        host,
        signal(),
        () => {
          starts.push(String(index));
          return gates[index].promise;
        },
        invocation,
      ),
    );
    await vi.waitFor(() => expect(host.status()).toEqual({ active: 2, queued: 1, limit: 2 }));
    expect(local.status()).toEqual({ active: 1, queued: 1, limit: 1 });
    expect(starts).toEqual(['0', '2']);
    gates[0].resolve('zero');
    await calls[0];
    await vi.waitFor(() => expect(starts).toEqual(['0', '2', '3']));
    gates[2].resolve('two');
    gates[3].resolve('three');
    gates[1].resolve('one');
    expect(await Promise.all(calls)).toEqual(['zero', 'one', 'two', 'three']);
    for (const owner of [local, other, host]) expect(owner.status()).toMatchObject({ active: 0, queued: 0 });
  });

  it('releases workspace admission on cancellation while waiting for host or racing its grant', async () => {
    const local = limiter(1);
    const host = limiter(1);
    const run = vi.fn(async () => 'unexpected');
    for (const race of [false, true]) {
      const occupied = await host.acquire(signal());
      const controller = new AbortController();
      const call = withReviewPermits(local, host, controller.signal, run, invocation);
      await vi.waitFor(() => expect(host.status().queued).toBe(1));
      if (race) occupied.release();
      controller.abort(new Error('deadline'));
      await expect(call).rejects.toThrow('deadline');
      occupied.release();
      for (const owner of [local, host]) expect(owner.status()).toEqual({ active: 0, queued: 0, limit: 1 });
    }
    expect(run).not.toHaveBeenCalled();
  });

  it('joins an interrupted reviewer before releasing and propagates reviewer errors', async () => {
    const local = limiter(1);
    const host = limiter(1);
    const shutdown = new AbortController();
    const started = deferred<AbortSignal>();
    const gate = deferred<string>();
    const call = withReviewPermits(
      local,
      host,
      invocation ? signal() : shutdown.signal,
      (requestSignal) => {
        started.resolve(requestSignal);
        return gate.promise;
      },
      invocation ? { runExit: (effect) => Effect.runPromiseExit(effect, { signal: shutdown.signal }) } : undefined,
    );
    const request = await started.promise;
    shutdown.abort();
    await vi.waitFor(() => expect(request.aborted).toBe(true));
    expect(host.status().active).toBe(1);
    gate.resolve('late');
    await expect(call).rejects.toBeDefined();
    await expect(
      withReviewPermits(
        local,
        host,
        signal(),
        async () => {
          throw new Error('provider');
        },
        invocation,
      ),
    ).rejects.toThrow('provider');
    for (const owner of [local, host]) expect(owner.status()).toEqual({ active: 0, queued: 0, limit: 1 });
  });

  it('keeps admission bounded and stale cleanup cannot unregister a replacement', async () => {
    const host = createReviewLimiter();
    const unregister = host.register('session', 2);
    unregister();
    host.register('session', 1);
    unregister();
    expect(host.status().limit).toBe(1);
    const permit = await host.acquire(signal());
    const waiting = Array.from({ length: 128 }, () => host.acquire(signal()));
    const local = limiter(1);
    await expect(withReviewPermits(local, host, signal(), async () => 'unexpected', invocation)).rejects.toThrow(
      'queue is full',
    );
    expect(local.status().active).toBe(0);
    permit.release();
    for (const pending of waiting) (await pending).release();
    expect(host.status()).toEqual({ active: 0, queued: 0, limit: 1 });
  });
});
