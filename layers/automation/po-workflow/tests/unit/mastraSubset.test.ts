import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod/v3';

import { decorateWorkflowNamespace } from '../../src/services/workflowTracker/loadMastra';
import { createMastraSubset } from '../../src/services/workflowTracker/mastraSubset';
describe('workflow guest bundle', () => {
  it('matches a fresh build of the subset and zod/v3', () => {
    const script = resolve(import.meta.dirname, '../../scripts/buildGuest.mjs');
    // Throws with the script's stale message when the checked-in bundle is out of date.
    expect(() => execFileSync(process.execPath, [script, '--check'], { stdio: 'pipe' })).not.toThrow();
  });

  it('leaves the desktop namespace and its lazy loading untouched', () => {
    const namespace = { name: 'example', summary: '', declarations: '', bind: () => ({}) };
    expect(
      decorateWorkflowNamespace(namespace, () => {
        throw new Error('must remain lazy');
      }),
    ).toBe(namespace);
  });
});

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('createMastraSubset abort handling', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('removes abort listeners after steps resolve or reject', async () => {
    const RealAbortController = globalThis.AbortController;
    type AbortListener = Parameters<AbortSignal['addEventListener']>[1];
    const active = new Set<AbortListener>();
    let added = 0;
    let removed = 0;

    vi.stubGlobal(
      'AbortController',
      class SpyAbortController {
        readonly #inner = new RealAbortController();
        readonly signal: AbortSignal;
        constructor() {
          const innerSignal = this.#inner.signal;
          this.signal = new Proxy(innerSignal, {
            get: (target, prop, receiver) => {
              if (prop === 'addEventListener') {
                return (type: string, listener: AbortListener, options?: AddEventListenerOptions) => {
                  if (type === 'abort') {
                    added += 1;
                    active.add(listener);
                  }
                  return target.addEventListener(type, listener, options);
                };
              }
              if (prop === 'removeEventListener') {
                return (type: string, listener: AbortListener, options?: EventListenerOptions) => {
                  if (type === 'abort') {
                    removed += 1;
                    active.delete(listener);
                  }
                  return target.removeEventListener(type, listener, options);
                };
              }
              const value = Reflect.get(target, prop, receiver) as unknown;
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        }
        abort(reason?: unknown) {
          this.#inner.abort(reason);
        }
      },
    );

    const engine = createMastraSubset();
    const ok = engine.createStep({
      id: 'ok',
      inputSchema: z.number(),
      outputSchema: z.number(),
      execute: async ({ inputData }: { inputData: unknown }) => Number(inputData) + 1,
    });
    const fail = engine.createStep({
      id: 'fail',
      inputSchema: z.number(),
      outputSchema: z.number(),
      execute: async () => {
        throw new Error('boom');
      },
    });
    const workflow = engine
      .createWorkflow({ id: 'listeners', inputSchema: z.number(), outputSchema: z.number() })
      .then(ok)
      .then(fail)
      .commit();

    const run = await workflow.createRun();
    const result = await run.start({ inputData: 1 });
    expect(result.status).toBe('failed');
    expect(added).toBe(2);
    expect(removed).toBe(2);
    expect(active.size).toBe(0);
  });

  it('cancels the host run and skips steps when cancelled during hooks.start', async () => {
    const startGate = deferred<void>();
    const cancel = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const executed = vi.fn(async () => 42);
    const engine = createMastraSubset({
      start: () => startGate.promise,
      step: async () => ({ cached: false }),
      output: async () => {},
      foreach: async () => {},
      finish,
      cancel,
    });
    const step = engine.createStep({
      id: 's1',
      inputSchema: z.null(),
      outputSchema: z.number(),
      execute: executed,
    });
    const workflow = engine
      .createWorkflow({ id: 'start-race', inputSchema: z.null(), outputSchema: z.number() })
      .then(step)
      .commit();

    const run = await workflow.createRun({ runId: 'r-start-race' });
    const started = run.start({ inputData: null });
    await run.cancel();
    expect(cancel).not.toHaveBeenCalled();
    startGate.resolve();
    const result = await started;
    expect(result.status).toBe('canceled');
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledWith('r-start-race');
    expect(executed).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it('rejects a hanging step immediately on cancel without recording output', async () => {
    const entered = deferred<void>();
    const output = vi.fn(async () => {});
    const cancel = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const engine = createMastraSubset({
      start: async () => {},
      step: async () => ({ cached: false }),
      output,
      foreach: async () => {},
      finish,
      cancel,
    });
    const step = engine.createStep({
      id: 'hang',
      inputSchema: z.null(),
      outputSchema: z.null(),
      execute: () => {
        entered.resolve();
        return new Promise<never>(() => {});
      },
    });
    const workflow = engine
      .createWorkflow({ id: 'hang-cancel', inputSchema: z.null(), outputSchema: z.null() })
      .then(step)
      .commit();

    const run = await workflow.createRun({ runId: 'r-hang' });
    const started = run.start({ inputData: null });
    await entered.promise;
    await run.cancel();
    const result = await started;
    expect(result.status).toBe('canceled');
    expect(output).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it('supports cancel and completion with the fallback controller when AbortController is missing', async () => {
    vi.stubGlobal('AbortController', undefined);
    const entered = deferred<void>();
    const engine = createMastraSubset();
    const hang = engine.createStep({
      id: 'hang',
      inputSchema: z.null(),
      outputSchema: z.null(),
      execute: () => {
        entered.resolve();
        return new Promise<never>(() => {});
      },
    });
    const ok = engine.createStep({
      id: 'ok',
      inputSchema: z.number(),
      outputSchema: z.number(),
      execute: async ({ inputData }: { inputData: unknown }) => Number(inputData) * 2,
    });

    const cancelRun = await engine
      .createWorkflow({ id: 'fb-cancel', inputSchema: z.null(), outputSchema: z.null() })
      .then(hang)
      .commit()
      .createRun();
    const started = cancelRun.start({ inputData: null });
    await entered.promise;
    await cancelRun.cancel();
    expect((await started).status).toBe('canceled');

    const okRun = await engine
      .createWorkflow({ id: 'fb-ok', inputSchema: z.number(), outputSchema: z.number() })
      .then(ok)
      .commit()
      .createRun();
    expect(await okRun.start({ inputData: 21 })).toMatchObject({ status: 'success', result: 42 });
  });
});
