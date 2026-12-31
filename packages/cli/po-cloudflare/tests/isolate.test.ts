// The edge `po/isolate` on Node: the same QuickJS wasm the Worker loads, read from disk.
import type { PoIsolateRequest } from '@agimon-ai/po-core/platform';
import { newQuickJSWASMModule, type QuickJSRuntime, type QuickJSWASMModule } from 'quickjs-emscripten';
import { describe, expect, it } from 'vitest';

import { createQuickJsIsolate } from '../src/composition/isolate';

const isolate = createQuickJsIsolate();

function run(source: string, overrides: Partial<PoIsolateRequest> = {}) {
  return isolate.run({ source, globals: {}, deadlineMs: 5_000, signal: new AbortController().signal, ...overrides });
}

describe('edge isolate', () => {
  it('passes globals by JSON, not by reference', () => {
    expect(isolate.liveObjects).toBe(false);
    expect(isolate.abiVersion).toBe(1);
  });

  it('returns the value of an async function body, with top-level await', async () => {
    await expect(run('const a = await Promise.resolve(20); return a * 2 + 2;')).resolves.toEqual({
      ok: true,
      value: 42,
    });
    await expect(run('let x = 1;')).resolves.toEqual({ ok: true, value: undefined });
  });

  it('bridges plain functions and namespace objects as JSON', async () => {
    const seen: unknown[] = [];
    const result = await run(
      `const sum = await add(2, 3);
       const page = await browser.navigate({ url: 'https://x.test' });
       return { sum, page, frozen: Object.isFrozen(browser), nested: await deep.inner.echo([1, 'two']) };`,
      {
        globals: {
          add: (a: number, b: number) => a + b,
          browser: {
            navigate: async (options: { url: string }) => {
              seen.push(options);
              return { title: 'X', url: options.url };
            },
          },
          deep: { inner: { echo: (value: unknown) => value } },
        },
      },
    );
    expect(result).toEqual({
      ok: true,
      value: { sum: 5, page: { title: 'X', url: 'https://x.test' }, frozen: true, nested: [1, 'two'] },
    });
    expect(seen).toEqual([{ url: 'https://x.test' }]);
  });

  it('keeps late namespace access frozen and stable after guest built-ins change', async () => {
    const result = await run(
      `const name = 'too' + 'ls';
       const listed = Object.keys(globalThis).includes(name);
       Object.keys = Object.freeze = Object.hasOwn = () => { throw new Error('guest override'); };
       const first = globalThis[name];
       return [listed, first === tools, Object.isFrozen(first), Object.isFrozen(first.deep),
         first.deep.read === tools.deep.read, await first.deep.read(), typeof args];`,
      {
        globals: { tools: { deep: { read: () => 42 } }, args: {} },
        guestSources: { args: '() => undefined' },
      },
    );
    expect(result).toEqual({ ok: true, value: [true, true, true, true, true, 42, 'undefined'] });
  });
  it('reads a wall clock in a time zone through the host Intl, which QuickJS lacks', async () => {
    const result = await run(
      `const at = Date.UTC(2026, 10, 13, 7, 4), timeZone = 'Australia/Sydney';
       const day = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });
       const clock = Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
       let refused = false;
       try { new Intl.DateTimeFormat('en', { timeZone: 'Mars/Base' }); } catch (error) { refused = error instanceof RangeError; }
       return {
         date: day.format(at),
         time: clock.formatToParts(new Date(at)).filter((part) => part.type !== 'literal').map((part) => part.value).join(':'),
         zone: day.resolvedOptions().timeZone,
         isFormat: day instanceof Intl.DateTimeFormat,
         local: new Date(at).toLocaleTimeString('en-GB', { timeZone, hour12: false }),
         invalid: new Date(Number.NaN).toLocaleDateString(),
         refused,
         hidden: typeof __po_intl,
       };`,
    );
    expect(result).toEqual({
      ok: true,
      value: {
        date: '2026-11-13',
        time: '18:04',
        zone: 'Australia/Sydney',
        isFormat: true,
        local: '18:04:00',
        invalid: 'Invalid Date',
        refused: true,
        hidden: 'undefined',
      },
    });
  });

  it('initializes trusted guest facades per run without exposing callbacks or the bridge', async () => {
    const seen: unknown[] = [];
    const overrides: Partial<PoIsolateRequest> = {
      globals: {
        workflow: {
          save: (value: unknown) => {
            seen.push(value);
            return value;
          },
        },
        other: { echo: (v: unknown) => v },
      },
      guestSources: {
        workflow: `(host) => { let count = 0; return Object.freeze({
          step: (execute) => execute(++count),
          save: host.save,
          bridge: typeof __po_g
        }); }`,
        missing: '() => { throw new Error("not admitted"); }',
      },
    };
    for (let i = 0; i < 2; i++) {
      expect(
        await run(
          `const value = workflow.step(n => n + 40);
        await workflow.save(value);
        let refused = false;
        try { Object.defineProperty(globalThis, 'other', {value: null}); } catch { refused = true; }
        return {value, bridge: workflow.bridge, refused, other: await other.echo(2)};`,
          overrides,
        ),
      ).toEqual({ ok: true, value: { value: 41, bridge: 'undefined', refused: true, other: 2 } });
    }
    expect(seen).toEqual([41, 41]);
  });

  it('rejects host failures and non-serializable values inside the script', async () => {
    const result = await run(
      `const out = [];
       try { await fail(); } catch (e) { out.push(e.name + ': ' + e.message); }
       try { await echo(() => 1); } catch (e) { out.push(e.name); }
       try { await leak(); } catch (e) { out.push(e.name); }
       return out;`,
      {
        globals: {
          fail: () => {
            throw new RangeError('nope');
          },
          echo: (value: unknown) => value,
          leak: () => ({ big: 1n }),
        },
      },
    );
    expect(result).toEqual({ ok: true, value: ['RangeError: nope', 'TypeError', 'TypeError'] });
  });

  it.each(['sync', 'async'])('preserves JSON host error metadata on %s failures', async (mode) => {
    const error = Object.assign(new Error('approval pending'), {
      name: 'ApprovalPendingError',
      approvalId: 'receipt-18',
      detail: { value: 7 },
      constructor: { unsafe: true },
    });
    const result = await run(
      `try { await fail() } catch (e) {
        return [e instanceof Error, e.name, e.message, e.approvalId, e.detail.value,
          Object.getPrototypeOf(e) === Error.prototype, Object.hasOwn(e, 'constructor')];
      }`,
      {
        globals: {
          fail:
            mode === 'sync'
              ? () => {
                  throw error;
                }
              : () => Promise.reject(error),
        },
      },
    );
    expect(result).toEqual({
      ok: true,
      value: [true, 'ApprovalPendingError', 'approval pending', 'receipt-18', 7, true, false],
    });
  });

  it('refuses oversized and non-JSON host error metadata inside the script', async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const result = await run(
      `const out = [];
       for (const fail of [huge, cyclic, callable]) {
         try { await fail(); } catch (e) { out.push([e instanceof Error, e.name]); }
       }
       return out;`,
      {
        globals: {
          huge: () => {
            throw Object.assign(new Error('pending'), { data: 'x'.repeat(1024 * 1024 + 1) });
          },
          cyclic: () => {
            throw Object.assign(new Error('pending'), { data: cyclic });
          },
          callable: () => {
            throw Object.assign(new Error('pending'), { data: () => undefined });
          },
        },
      },
    );
    expect(result).toEqual({
      ok: true,
      value: [
        [true, 'RangeError'],
        [true, 'TypeError'],
        [true, 'TypeError'],
      ],
    });
  });

  it('refuses a live object global without running', async () => {
    let ran = false;
    const result = await run('return 1;', {
      globals: {
        live: new (class Page {
          click() {
            ran = true;
          }
        })(),
      },
    });
    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'error',
        name: 'TypeError',
        message: 'Global "live" is not a JSON function; live objects are not available on this host',
      },
    });
    expect(ran).toBe(false);
  });

  it('stops while(true){} at the deadline', async () => {
    const started = Date.now();
    const result = await run('while (true) {}', { deadlineMs: 200 });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'timeout', message: expect.stringContaining('Check for completed writes') },
    });
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('stops a script awaiting a host call that never settles at the deadline', async () => {
    const result = await run('await hang(); return 1;', {
      deadlineMs: 100,
      globals: { hang: () => new Promise(() => undefined) },
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'timeout', message: expect.stringContaining('Check for completed writes') },
    });
  });

  it('stops on abort, while running and while waiting', async () => {
    const running = new AbortController();
    const loop = await run('await stop(); while (true) {}', {
      signal: running.signal,
      globals: { stop: () => running.abort() },
    });
    expect(loop).toMatchObject({ ok: false, error: { kind: 'aborted' } });
    // Interrupting the resumed async job poisons that wasm instance; the next run gets a fresh one.
    await expect(run('return 1;')).resolves.toEqual({ ok: true, value: 1 });

    const waiting = new AbortController();
    setTimeout(() => waiting.abort(), 50);
    const idle = await run('await hang();', {
      signal: waiting.signal,
      globals: { hang: () => new Promise(() => undefined) },
    });
    expect(idle).toMatchObject({ ok: false, error: { kind: 'aborted' } });

    const before = new AbortController();
    before.abort();
    expect(await run('return 1;', { signal: before.signal })).toMatchObject({ ok: false, error: { kind: 'aborted' } });
  });

  it('stops a giant array at the memory limit', async () => {
    const started = Date.now();
    const result = await run('const a = []; while (true) a.push(new Array(10000).fill(a.length));', {
      memoryLimitBytes: 8 * 1024 * 1024,
      deadlineMs: 10_000,
    });
    expect(result).toMatchObject({ ok: false, error: { kind: 'error', message: expect.stringMatching(/memory/u) } });
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('caps each JSON crossing at 1 MiB', async () => {
    const big = 'x'.repeat(1024 * 1024 + 1);
    let called = false;
    const result = await run(
      `const out = [];
       try { await echo(${JSON.stringify(big.slice(0, 10))}.repeat(${big.length / 10 + 1})); } catch (e) { out.push(e.name); }
       try { await huge(); } catch (e) { out.push(e.name); }
       return out;`,
      {
        globals: {
          echo: () => {
            called = true;
          },
          huge: () => big,
        },
      },
    );
    expect(result).toEqual({ ok: true, value: ['RangeError', 'RangeError'] });
    expect(called).toBe(false);
    expect(await run(`return 'x'.repeat(${big.length});`)).toMatchObject({
      ok: false,
      error: { kind: 'error', name: 'RangeError' },
    });
  });

  it('caps pending host calls at 64', async () => {
    const result = await run(
      `const calls = Array.from({ length: 65 }, () => wait().then(() => 'ok', (e) => e.message));
       return (await Promise.all(calls)).filter((r) => r !== 'ok');`,
      { globals: { wait: () => new Promise((resolve) => setTimeout(resolve, 10)) } },
    );
    expect(result).toEqual({ ok: true, value: ['Too many pending host calls (at most 64)'] });
  });

  it('reports syntax errors as compile errors with the JavaScript hint and line', async () => {
    const result = await run('const a = 1;\nconst b: number = 2;\nreturn b;');
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'compile', name: 'SyntaxError', line: 2, message: expect.stringContaining('not TypeScript') },
    });
  });

  it('rejects import() and static imports cleanly', async () => {
    await expect(run('try { await import("session:exec-1") } catch (e) { return e.message }')).resolves.toEqual({
      ok: true,
      value: expect.stringContaining('import() is not available on this host'),
    });
    expect(await run('import x from "y";\nreturn x;')).toMatchObject({
      ok: false,
      error: { kind: 'compile', message: expect.stringContaining('import() is not available on this host') },
    });
  });

  it('reports thrown errors with name, message and line', async () => {
    const result = await run('const a = 1;\nthrow new TypeError("bad " + a);');
    expect(result).toMatchObject({ ok: false, error: { kind: 'error', name: 'TypeError', message: 'bad 1', line: 2 } });
  });

  it('disposes every runtime, including after failures', async () => {
    const runtimes: QuickJSRuntime[] = [];
    let loads = 0;
    const tracking = createQuickJsIsolate(async () => {
      loads += 1;
      const quickjs = await newQuickJSWASMModule();
      return {
        newRuntime: () => {
          const runtime = quickjs.newRuntime();
          runtimes.push(runtime);
          return runtime;
        },
      } as unknown as QuickJSWASMModule;
    });
    const go = (source: string, overrides: Partial<PoIsolateRequest> = {}) =>
      tracking.run({ source, globals: {}, deadlineMs: 2_000, signal: new AbortController().signal, ...overrides });
    await go('return 1;');
    await go('throw new Error("x")');
    await go('const x: = ;');
    await go('while (true) {}', { deadlineMs: 50 });
    await go('const a = []; while (true) a.push(new Array(10000));', { memoryLimitBytes: 4 * 1024 * 1024 });
    await go('await hang();', { deadlineMs: 50, globals: { hang: () => new Promise(() => undefined) } });
    expect(runtimes).toHaveLength(6);
    expect(runtimes.filter((runtime) => runtime.alive)).toEqual([]);
    // Runs share one instance; only the interrupted while(true) run replaced it.
    expect(loads).toBe(2);
    // The shared wasm module still works after all of that.
    await expect(go('return 6 * 7;')).resolves.toEqual({ ok: true, value: 42 });
  });

  it('resolves Unavailable when QuickJS cannot load', async () => {
    const broken = createQuickJsIsolate(() => Promise.reject(new Error('no wasm')));
    await expect(
      broken.run({ source: 'return 1;', globals: {}, deadlineMs: 1_000, signal: new AbortController().signal }),
    ).resolves.toEqual({
      ok: false,
      error: { kind: 'error', name: 'Unavailable', message: expect.stringContaining('No script ran') },
    });
  });
});
