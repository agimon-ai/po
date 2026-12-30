import { describe, expect, it, vi } from 'vitest';

import { createRunnerResourcePool, sessionResources } from '../../../src/services/runnerResourcePool';

describe('runner resource pool', () => {
  it('shares one value and disposes it only after the last holder releases', async () => {
    const pool = createRunnerResourcePool();
    const create = vi.fn(() => ({ id: 1 }));
    const dispose = vi.fn();
    const first = await pool.lease('host', create, dispose);
    const second = await pool.lease(['host'], create, dispose);
    expect(second.value).toBe(first.value);
    expect(create).toHaveBeenCalledOnce();
    await first.release();
    await first.release();
    expect(dispose).not.toHaveBeenCalled();
    await second.release();
    expect(dispose).toHaveBeenCalledExactlyOnceWith(first.value);
  });

  it('forgets a value that failed to create, so the next lease creates it again', async () => {
    const pool = createRunnerResourcePool();
    await expect(pool.lease('host', () => Promise.reject(new Error('boom')))).rejects.toThrow('boom');
    expect((await pool.lease('host', () => 'ok')).value).toBe('ok');
  });

  it('releases a session in reverse order and reports every failed release', async () => {
    const pool = createRunnerResourcePool();
    const order: string[] = [];
    const one = sessionResources(pool);
    await one.resources.acquire(
      'a',
      () => 'a',
      (value) => void order.push(value),
    );
    await one.resources.acquire(
      'b',
      () => 'b',
      (value) => void order.push(value),
    );
    await one.release();
    expect(order).toEqual(['b', 'a']);

    const failing = sessionResources(pool);
    const fail = (value: string) => {
      throw new Error(value);
    };
    await failing.resources.acquire('c', () => 'c', fail);
    await expect(failing.release()).rejects.toThrow('c');
    const multiple = sessionResources(pool);
    await multiple.resources.acquire('d', () => 'd', fail);
    await multiple.resources.acquire('e', () => 'e', fail);
    await expect(multiple.release()).rejects.toBeInstanceOf(AggregateError);
  });

  it('does not create a new generation until the previous disposal finishes', async () => {
    const pool = createRunnerResourcePool();
    let finish!: () => void;
    const disposing = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const first = await pool.lease(
      'host',
      () => 'old',
      () => disposing,
    );
    const closing = first.release();
    const create = vi.fn(() => 'new');
    const pending = pool.lease('host', create);
    await Promise.resolve();
    expect(create).not.toHaveBeenCalled();
    finish();
    await closing;
    const next = await pending;
    expect(next.value).toBe('new');
    await next.release();
  });

  it('releases a late lease and refuses further acquisition after session retirement', async () => {
    const session = sessionResources(createRunnerResourcePool());
    const release = vi.fn();
    let finish!: (value: string) => void;
    const ready = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const create = vi.fn(() => ready);
    const pending = session.resources.acquire('host', create, release);
    const rejected = expect(pending).rejects.toThrow('session resources are closed');
    await vi.waitFor(() => expect(create).toHaveBeenCalledOnce());
    const closing = session.release();
    finish('late');
    await closing;
    await rejected;
    await expect(session.resources.acquire('host', create, release)).rejects.toThrow('session resources are closed');
    expect(release).toHaveBeenCalledExactlyOnceWith('late');
    expect(create).toHaveBeenCalledOnce();
  });
});
