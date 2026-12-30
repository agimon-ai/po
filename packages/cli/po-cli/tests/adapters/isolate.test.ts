import { EventEmitter } from 'node:events';
import vm from 'node:vm';

import { FS_SYNC_METHOD_NAMES } from '@agimon-ai/po-codemode';
import type { PoIsolateRequest } from '@agimon-ai/po-core/platform';
import { describe, expect, it, vi } from 'vitest';

import { createNodeIsolate } from '../../src/bin/hostBootstrap';
import type { NodeIsolateOptions } from '../../src/builders/isolate';
import { compileScript } from '../../src/builders/isolate/compile';
import { createMembrane, type ScriptRealm } from '../../src/builders/isolate/membrane';
import { createNodeNpm } from '../../src/builders/npm';

function runScript(request: PoIsolateRequest, options?: NodeIsolateOptions) {
  return createNodeIsolate(options).run(request);
}

it('distinguishes identical guest and host exceptions by identity', async () => {
  const original = new TypeError('same');
  const globals = {
    fail: async () => {
      throw original;
    },
  };
  const onUncaught = vi.fn();
  await run('await fail()', globals, { onUncaught });
  expect(onUncaught.mock.calls[0][1]).toBe(original);
  expect(onUncaught.mock.calls[0][0]).toBe('host');
  await run('try {await fail()} catch {throw new TypeError("same")}', globals, { onUncaught });
  expect(onUncaught.mock.calls[1][0]).toBe('script');
  await run('try {await fail()} catch {}', globals, { onUncaught });
  expect(onUncaught).toHaveBeenCalledTimes(2);
});
const DEADLINE_MS = 250;
// Generous: the full suite runs many projects in parallel and timers drift under load.
const SLACK_MS = 500;

async function run(
  source: string,
  globals: Record<string, unknown> = {},
  options: Partial<Parameters<typeof runScript>[0]> = {},
) {
  const started = performance.now();
  const result = await runScript({
    source,
    globals,
    deadlineMs: DEADLINE_MS,
    signal: new AbortController().signal,
    ...options,
  });
  return { result, elapsed: performance.now() - started };
}

describe('compileScript', () => {
  it('strips TypeScript and guards loops and function bodies', () => {
    const code = compileScript(
      'const xs: number[] = [1]; while (true) x(); const f = (): number => 1; function g() {}',
    );
    expect(code).not.toContain(': number');
    expect(code).toMatch(/while \(true\) \{__po_g\(\);/u);
    expect(code).toContain('(__po_g(),');
    expect(code.match(/__po_g\(\)/gu)?.length).toBeGreaterThanOrEqual(4);
  });

  it('rejects the reserved guard name', () => {
    expect(() => compileScript('__po_g = () => {}')).toThrow(/reserved/u);
  });
});

describe('runScript', () => {
  it('returns the script value and keeps live objects by identity', async () => {
    const live = { id: 7, read: () => 'ok' };
    const { result } = await run('return { same: probe.same(thing), text: thing.read(), n: 1 + 1 }', {
      thing: live,
      probe: { same: (value: unknown) => value === live },
    });
    expect(result).toEqual({
      ok: true,
      value: { same: true, text: 'ok', n: 2 },
    });
  });

  it.each([
    ['sync loop', 'while(true){}'],
    ['loop of awaits', 'for(;;){ await 0 }'],
    ['loop that catches the limit', 'while(true){ try { await 0 } catch {} }'],
    ['spin after a host await', 'await pause(); while(true){}'],
    ['generator loop', 'function* g(){ while(true) yield 1 } for (const x of g()) {}'],
    ['callback loop', '[1].forEach(() => { for(;;){} })'],
    ['statement body', 'let i = 0; while(true) i++'],
  ])('stops a %s at the deadline', async (_name, source) => {
    const { result, elapsed } = await run(source, {
      pause: () => new Promise((resolve) => setTimeout(resolve, 5)),
    });
    expect(result).toMatchObject({ ok: false, error: { kind: 'timeout' } });
    expect(elapsed).toBeLessThan(DEADLINE_MS + SLACK_MS);
  });

  it('times out a script waiting on a promise that never settles', async () => {
    const { result } = await run('await never()', {
      never: () => new Promise(() => undefined),
    });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'timeout', name: 'TimeoutError' },
    });
  });

  it.each(['sync', 'async'])('does not mistake a %s dependency TimeoutError for its own deadline', async (mode) => {
    const error = Object.assign(new Error('Dependency deadline exceeded'), {
      name: 'TimeoutError',
    });
    const { result } = await run('await fail()', {
      fail:
        mode === 'sync'
          ? () => {
              throw error;
            }
          : () => Promise.reject(error),
    });
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'error',
        name: 'TimeoutError',
        message: expect.stringContaining('Dependency deadline exceeded'),
      },
    });
  });

  it('reports an abort', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    // A microtask spin starves timers, so abort only preempts scripts that yield to the event loop.
    const { result } = await run(
      'await never()',
      { never: () => new Promise(() => undefined) },
      { signal: controller.signal, deadlineMs: 5_000 },
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
  });

  it('reports an already-aborted run without waiting for its deadline', async () => {
    const controller = new AbortController();
    controller.abort();
    const { result } = await run(
      'await never()',
      { never: () => new Promise(() => undefined) },
      { signal: controller.signal },
    );
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'aborted', name: 'AbortError' },
    });
  });

  it.each([
    ['null', 'null'],
    ['undefined', 'undefined'],
    ['42', '42'],
    ['"failure"', 'failure'],
  ])('reports a thrown %s without requiring an Error object', async (source, message) => {
    expect((await run(`throw ${source}`)).result).toEqual({
      ok: false,
      error: { kind: 'error', name: 'Error', message },
    });
  });

  it('reports compile errors and script errors with the failing line', async () => {
    expect((await run('const = 1')).result).toMatchObject({
      ok: false,
      error: { kind: 'compile' },
    });
    const { result } = await run('const a = 1;\nthrow new TypeError("bad " + a)');
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'error', name: 'TypeError' },
    });
    expect(result.ok === false && result.error.message).toMatch(/bad 1[\s\S]*at: throw new TypeError/u);
  });

  it('reports syntax errors as plain text without terminal color codes', async () => {
    const { result } = await run('const a = 1;\nconst b = 2 3;');
    expect(result).toMatchObject({ ok: false, error: { kind: 'compile', name: 'SyntaxError' } });
    const message = result.ok === false ? result.error.message : '';
    expect(message).not.toContain('\u001b');
    expect(message).not.toMatch(/\[\d+m/u);
    expect(message.length).toBeGreaterThan(0);
  });

  it('maps an error in a guarded class static initializer to its source line', async () => {
    const { result } = await run('const n: number = 1;\nclass C {\nstatic { throw new Error("static " + n) }\n}');
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'error',
        line: 3,
        message: expect.stringContaining('static 1'),
      },
    });
  });

  it('blocks eval and hides the constructor of live objects', async () => {
    expect((await run('return eval("1")')).result).toMatchObject({
      ok: false,
      error: { name: 'EvalError' },
    });
    const { result } = await run('return [typeof thing.constructor, Object.getPrototypeOf(thing)]', {
      thing: { a: 1 },
    });
    expect(result).toEqual({ ok: true, value: ['undefined', null] });
  });

  it('contains a throwing callback and removes listeners when the run ends', async () => {
    const emitter = new EventEmitter();
    const diagnostics: string[] = [];
    const { result } = await run(
      'emitter.on("tick", () => { throw new Error("boom") }); emitter.emit("tick"); return emitter.listenerCount("tick")',
      { emitter },
      { onDiagnostic: (message) => diagnostics.push(message) },
    );
    expect(result).toEqual({ ok: true, value: 1 });
    expect(diagnostics.join('\n')).toMatch(/boom/u);
    expect(emitter.listenerCount('tick')).toBe(0);
  });

  it('sends callback source without guard calls', async () => {
    const page = { evaluate: vi.fn((fn: () => unknown) => String(fn)) };
    const { result } = await run('return page.evaluate(() => { for (const x of [1]) {} return document.title })', {
      page,
    });
    expect(result.ok).toBe(true);
    expect(result.ok && String(result.value)).not.toContain('__po_g');
    expect(result.ok && String(result.value)).toContain('document.title');
  });

  it('turns host errors into script errors and keeps unawaited rejections out of the process', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const { result } = await run(
        'fail(); try { await fail() } catch (e) { return e instanceof Error && e.message }',
        {
          fail: () => Promise.reject(new Error('nope')),
        },
      );
      expect(result).toEqual({ ok: true, value: 'nope' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it.each(['sync', 'async'])('preserves wrapped host error metadata on %s failures', async (mode) => {
    const error = Object.assign(new Error('approval pending'), {
      name: 'ApprovalPendingError',
      approvalId: 'receipt-18',
      detail: { value: 7, secret: 'hidden' },
      secret: 'hidden',
      constructor: { unsafe: true },
    });
    const { result } = await run(
      `try { await fail() } catch (e) {
        return [e instanceof Error, e.name, e.message, e.approvalId,
          e.detail.value, typeof e.detail.constructor, Object.getPrototypeOf(e.detail),
          typeof e.secret, typeof e.detail.secret, Object.getPrototypeOf(e) === Error.prototype,
          Object.hasOwn(e, 'constructor')];
      }`,
      {
        fail:
          mode === 'sync'
            ? () => {
                throw error;
              }
            : () => Promise.reject(error),
      },
      { deny: ['secret'] },
    );
    expect(result).toEqual({
      ok: true,
      value: [
        true,
        'ApprovalPendingError',
        'approval pending',
        'receipt-18',
        7,
        'undefined',
        null,
        'undefined',
        'undefined',
        true,
        false,
      ],
    });
  });

  it('applies the deny list', async () => {
    const page = { close: () => 'closed', title: () => 't' };
    const { result } = await run('return [typeof page.close, page.title()]', { page }, { deny: ['close'] });
    expect(result).toEqual({ ok: true, value: ['undefined', 't'] });
  });
});

describe('runScript import()', () => {
  const sources: Record<string, string> = {
    double:
      '/** Doubles x. */\nreturn { doubled: args.x * 2, same: (await import("double")).default === (await import("double")) };',
    chain: 'const half = await import("half");\nreturn (await half(args)) + 1;',
    half: 'return args.x / 2;',
    spin: 'while (true) {}',
    broken: 'const a = 1;\n\nthrow new RangeError("bad import " + a);',
    static: 'import x from "y";\nreturn x;',
  };
  const resolveImport = vi.fn(async (specifier: string) => {
    const source = sources[specifier];
    if (source === undefined) throw new Error(`Unknown script ${specifier}`);
    return { id: `/codemode/${specifier}.ts`, source };
  });

  it('chains scripts with args, return values, the default alias and a per-run cache', async () => {
    const { result } = await run(
      'const double = await import("double");\nconst chain = (await import("chain")).default;\n' +
        'return [await double({ x: 21 }), await chain({ x: 8 }), double === (await import("double"))];',
      {},
      { resolveImport },
    );
    expect(result).toEqual({
      ok: true,
      value: [{ doubled: 42, same: true }, 5, true],
    });
  });

  it('retries failed imports and shares a resolved module across aliases', async () => {
    const exports = { value: 7 };
    const resolver = vi
      .fn()
      .mockRejectedValueOnce(new Error('temporary import failure'))
      .mockResolvedValue({ kind: 'module', id: 'npm:shared', exports });
    const { result } = await run(
      'let message; try { await import("first") } catch (error) { message = error.message }' +
        ' const a = await import("first"); const b = await import("alias"); return [message, a === b, b.value];',
      {},
      { resolveImport: resolver },
    );
    expect(result).toEqual({
      ok: true,
      value: ['temporary import failure', true, 7],
    });
    expect(resolver.mock.calls).toEqual([['first'], ['first'], ['alias']]);
  });

  it('keeps the deadline inside an imported loop', async () => {
    const { result, elapsed } = await run('await (await import("spin"))()', {}, { resolveImport });
    expect(result).toMatchObject({ ok: false, error: { kind: 'timeout' } });
    expect(elapsed).toBeLessThan(DEADLINE_MS + SLACK_MS);
  });

  it('points an imported error at the imported file and line', async () => {
    const { result } = await run('return await (await import("broken"))()', {}, { resolveImport });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'error', name: 'RangeError' },
    });
    expect(result.ok === false && result.error.message).toMatch(
      /bad import 1\n {4}at \/codemode\/broken\.ts:3: throw new RangeError/u,
    );
  });

  it('rejects static imports and reports the failing line of the exec script', async () => {
    expect((await run('import x from "y";\nreturn x;')).result).toMatchObject({
      ok: false,
      error: {
        kind: 'compile',
        message: expect.stringContaining('use await import(...)'),
      },
    });
    const { result } = await run('return await import("static")', {}, { resolveImport });
    expect(result.ok === false && result.error.message).toMatch(/\/codemode\/static\.ts: .*use await import/u);
    expect((await run('const a = 1;\n\nthrow new Error("x")')).result).toMatchObject({ error: { line: 3 } });
  });

  it('imports host modules without changing exports or their default', async () => {
    const exports = Object.freeze({
      default: (n: number) => n * 2,
      label: 'host',
    });
    const resolveImport = vi.fn(async () => ({
      kind: 'module' as const,
      id: 'npm:pkg',
      exports,
    }));
    const { result } = await run(
      'const [a, b] = await Promise.all([import("npm:pkg"), import("npm:pkg")]); return [a === b, a.default(3), a.label];',
      {},
      { resolveImport },
    );
    expect(result).toEqual({ ok: true, value: [true, 6, 'host'] });
    expect(exports.default(2)).toBe(4);
    expect(resolveImport).toHaveBeenCalledTimes(1);
  });

  it('runs real Node built-ins from the host loader, including a short self-cleaning child', async () => {
    const npm = createNodeNpm({
      poHome: '/unused',
      homeDirectory: '/unused',
      temporaryDirectory: '/unused',
      environment: {},
    });
    const { result } = await run(
      `const os = await import("node:os"); const crypto = await import("node:crypto"); const events = await import("node:events");
       const { Buffer } = await import("node:buffer"); const { Readable } = await import("node:stream");
       const { execFileSync } = await import("node:child_process");
       const emitter = new events.EventEmitter(); let hits = 0; emitter.on("x", () => { hits++ }); emitter.emit("x");
       const stream = Readable.from(["finite stream"]);
       let streamed = "";
       try {
         await new Promise((resolve, reject) => {
           stream.on("data", chunk => { streamed += chunk }); stream.once("end", resolve); stream.once("error", reject);
         });
       } finally { stream.destroy() }
       const out = execFileSync(nodePath, ["-e", "process.stdout.write('ok')"], { timeout: 5000 }).toString();
       return [typeof os.platform(), crypto.createHash("sha256").update("a").digest("hex").length, hits,
         Buffer.from("buffer").toString(), streamed, out];`,
      { nodePath: process.execPath },
      {
        deadlineMs: 10_000,
        resolveImport: async (specifier) => ({
          kind: 'module' as const,
          id: specifier,
          exports: await npm.import(specifier, { sessionId: 'smoke' }),
        }),
      },
    );
    expect(result).toEqual({ ok: true, value: ['string', 64, 1, 'buffer', 'finite stream', 'ok'] });
  });

  it('constructs host classes with wrapped arguments and instances', async () => {
    class Counter {
      constructor(private readonly options: { start: number }) {}
      add(n: number) {
        return this.options.start + n;
      }
    }
    const { result } = await run(
      'const { Counter } = await import("npm:counter"); const c = new Counter({ start: 7 }); return [c.add(2), typeof c.constructor, Object.getPrototypeOf(c)];',
      {},
      {
        resolveImport: async () => ({
          kind: 'module' as const,
          id: 'npm:counter',
          exports: { Counter },
        }),
      },
    );
    expect(result).toEqual({ ok: true, value: [9, 'undefined', null] });
  });

  it('supports async module functions, callbacks and converted errors', async () => {
    const { result } = await run(
      'const p = await import("npm:async"); const value = await p.map(3, n => n * 2); try { await p.fail(); } catch (e) { return [value, e instanceof Error, e.message]; }',
      {},
      {
        resolveImport: async () => ({
          kind: 'module' as const,
          id: 'npm:async',
          exports: {
            map: async (value: number, callback: (n: number) => number) => callback(value),
            fail: async () => {
              throw new Error('module error');
            },
          },
        }),
      },
    );
    expect(result).toEqual({ ok: true, value: [6, true, 'module error'] });
  });

  it('awaits fs sync calls against an async fs module and refuses them where await cannot reach', async () => {
    const files: Record<string, string> = { '/a.txt': 'alpha' };
    const { result } = await run(
      'const fs = await import("node:fs"); const { readFileSync } = fs;' +
        ' const out = []; for (const f of ["/a.txt", "/b.txt"]) out.push(fs.existsSync(f) ? readFileSync(f, "utf8") : null);' +
        ' return out;',
      {},
      {
        resolveImport: async () => ({
          kind: 'module' as const,
          id: 'node:fs',
          exports: {
            existsSync: async (path: string) => path in files,
            readFileSync: async (path: string) => files[path],
          },
        }),
      },
    );
    expect(result).toEqual({ ok: true, value: ['alpha', null] });
    expect(() => compileScript('["/a"].sort((x, y) => fs.statSync(x).size - fs.statSync(y).size)')).toThrow(
      /statSync cannot run in this non-async function/u,
    );
    expect(() => compileScript('["/a"].filter(fs.existsSync)')).toThrow(/Call existsSync directly/u);
  });

  it('converts fs sync calls inside array callbacks to ordered awaited helpers', async () => {
    const files: Record<string, string> = { '/a': 'A', '/c': 'C' };
    const seen: string[] = [];
    const { result } = await run(
      'const fs = await import("node:fs"); const xs = ["/a", "/b", "/c"];' +
        ' const kept = xs.filter((f) => fs.existsSync(f)).map((f) => fs.readFileSync(f, "utf8"));' +
        ' return [kept, xs.some((f) => !fs.existsSync(f)), xs.find((f) => fs.existsSync(f) && f !== "/a"),' +
        ' xs.findIndex(function (f) { return !fs.existsSync(f); }), xs.every((f) => fs.existsSync(f))];',
      {},
      {
        resolveImport: async () => ({
          kind: 'module' as const,
          id: 'node:fs',
          exports: {
            existsSync: async (path: string) => {
              seen.push(path);
              await new Promise((resolve) => setTimeout(resolve, path === '/a' ? 5 : 0));
              return path in files;
            },
            readFileSync: async (path: string) => files[path],
          },
        }),
      },
    );
    expect(result).toEqual({
      ok: true,
      value: [['A', 'C'], true, '/c', 1, false],
    });
    // Sequential: the slow first call still finishes before the second starts.
    expect(seen.slice(0, 3)).toEqual(['/a', '/b', '/c']);
  });

  it('revokes imported constructors and constructed instances at run end', () => {
    const context = vm.createContext({});
    const realm = vm.runInContext('({ Error, Promise, Object, Array, Function })', context) as ScriptRealm;
    const membrane = createMembrane(realm);
    const Constructor = membrane.wrap(
      class Counter {
        read() {
          return 1;
        }
      },
    ) as new () => { read(): number };
    const instance = new Constructor();
    expect(instance.read()).toBe(1);
    membrane.end();
    expect(() => new Constructor()).toThrow();
    expect(() => instance.read()).toThrow();
  });

  it('converts constructor failures and rejects new on nonconstructible functions', async () => {
    class Broken {
      constructor() {
        throw new RangeError('broken constructor');
      }
    }
    const { result } = await run(
      'const p = await import("npm:counter"); const errors = []; for (const C of [p.Broken, p.arrow]) { try { new C(); } catch (e) { errors.push([e instanceof Error, e.name]); } } return errors;',
      {},
      {
        resolveImport: async () => ({
          kind: 'module' as const,
          id: 'npm:counter',
          exports: { Broken, arrow: () => undefined },
        }),
      },
    );
    expect(result).toEqual({
      ok: true,
      value: [
        [true, 'RangeError'],
        [true, 'TypeError'],
      ],
    });
  });

  it('does not expose modules after run cancellation', async () => {
    const controller = new AbortController();
    const { result } = await run(
      'return await import("npm:late")',
      {},
      {
        signal: controller.signal,
        resolveImport: async () => {
          controller.abort();
          return {
            kind: 'module' as const,
            id: 'npm:late',
            exports: { value: 1 },
          };
        },
      },
    );
    expect(result).toMatchObject({ ok: false, error: { kind: 'aborted' } });
  });

  it('says import() is unavailable without a resolver and reserves the import hook', async () => {
    const { result } = await run('return await import("double")');
    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: 'error',
        message: expect.stringContaining('import() is not available on this host'),
      },
    });
    expect(() => compileScript('__po_import("x")')).toThrow(/reserved/u);
    expect(compileScript('const f = () => import("x")')).toContain('(__po_g(),__po_import("x"))');
  });
  it('caps the synchronous watchdog and guarded continuations for a long asynchronous deadline', async () => {
    vi.useFakeTimers();
    const watchdog = vi.spyOn(vm.Script.prototype, 'runInContext');
    try {
      expect((await run('return 1', {}, { deadlineMs: 7_200_000 })).result).toEqual({ ok: true, value: 1 });
      expect(watchdog.mock.calls.some(([, options]) => options?.timeout === 5_100)).toBe(true);
      const { result } = await run(
        'await pause(); advance(); while (true) {}',
        {
          pause: async () => undefined,
          advance: () => vi.setSystemTime(Date.now() + 5_001),
        },
        { deadlineMs: 7_200_000 },
      );
      expect(result).toMatchObject({
        ok: false,
        error: { kind: 'timeout', message: 'Script exceeded 5000 ms.' },
      });
      const swallowed = await run(
        'return await invoke(async () => { advance(); while (true) {} })',
        {
          invoke: async (callback: () => Promise<unknown>) => await callback(),
          advance: () => vi.setSystemTime(Date.now() + 5_001),
        },
        { deadlineMs: 7_200_000 },
      );
      expect(swallowed.result).toMatchObject({
        ok: false,
        error: { kind: 'timeout' },
      });
    } finally {
      watchdog.mockRestore();
      vi.useRealTimers();
    }
  });

  it('aborts a synchronous infinite loop within the bounded watchdog limit even with a long deadline', async () => {
    const { result, elapsed } = await run('while(true){}', {}, { deadlineMs: 60_000 });
    expect(result).toMatchObject({
      ok: false,
      error: { kind: 'timeout', message: 'Script exceeded 5000 ms.' },
    });
    expect(elapsed).toBeLessThan(6_500);
  }, 10_000);

  it('throws loudly when memoryLimitBytes is requested on the Node vm isolate', async () => {
    await expect(run('return 1', {}, { memoryLimitBytes: 16 * 1024 * 1024 })).rejects.toThrow(/memoryLimitBytes/u);
  });

  it('allows an asynchronous wait longer than the synchronous budget', async () => {
    vi.useFakeTimers();
    try {
      const { result } = await run(
        'await pause(); return 42',
        {
          pause: async () => {
            await vi.advanceTimersByTimeAsync(180_000);
          },
        },
        { deadlineMs: 7_200_000 },
      );
      expect(result).toEqual({ ok: true, value: 42 });
    } finally {
      vi.useRealTimers();
    }
  });
  it('tracks only synchronous compile/eval steps and exits before pending promises settle or on throw', async () => {
    const active = new Map<string, number>();
    const observed: string[] = [];
    const trackSyncJob = <T>(name: string, fn: () => T): T => {
      active.set(name, (active.get(name) ?? 0) + 1);
      observed.push(name);
      try {
        return fn();
      } finally {
        const left = (active.get(name) ?? 1) - 1;
        if (left === 0) active.delete(name);
        else active.set(name, left);
      }
    };
    let activeDuringSyncPrefix = -1;
    let activeDuringAsyncWait = -1;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pendingRun = runScript(
      {
        source: 'await wait(); return "done";',
        globals: {
          wait: async () => {
            activeDuringSyncPrefix = active.size;
            await new Promise((resolve) => setTimeout(resolve, 5));
            activeDuringAsyncWait = active.size;
            await gate;
          },
        },
        deadlineMs: 2_000,
        signal: new AbortController().signal,
      },
      { trackSyncJob },
    );
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(active.size).toBe(0);
    expect(activeDuringSyncPrefix).toBe(1);
    expect(activeDuringAsyncWait).toBe(0);
    expect(observed).toEqual(expect.arrayContaining(['isolate_compile', 'isolate_prelude', 'isolate_sync_eval']));
    release();
    expect(await pendingRun).toEqual({ ok: true, value: 'done' });

    const compileErr = await runScript(
      {
        source: 'const = ;',
        globals: {},
        deadlineMs: 2_000,
        signal: new AbortController().signal,
      },
      { trackSyncJob },
    );
    expect(compileErr.ok).toBe(false);
    expect(active.size).toBe(0);

    const throwErr = await runScript(
      {
        source: 'throw new Error("sync boom")',
        globals: {},
        deadlineMs: 2_000,
        signal: new AbortController().signal,
      },
      { trackSyncJob },
    );
    expect(throwErr.ok).toBe(false);
    expect(active.size).toBe(0);
  });
});

describe('isolate *Sync compiler parity and fs membrane round-trips', () => {
  it('rewrites every canonical FS_SYNC_METHOD_NAMES entry for namespace, destructured, and nested calls', () => {
    for (const method of FS_SYNC_METHOD_NAMES) {
      expect(compileScript(`return fs.${method}("a")`)).toContain(`(await fs.${method}("a"))`);
      expect(compileScript(`return ${method}("a")`)).toContain(`(await ${method}("a"))`);
    }
    const nested = compileScript('return [fs.readFileSync("a"), fs.statSync("b").isFile()]');
    expect(nested).toContain('(await fs.readFileSync("a"))');
    expect(nested).toContain('(await fs.statSync("b")).isFile()');
  });

  it('guides toward node:fs/promises when *Sync is used in non-rewritable contexts', () => {
    expect(() => compileScript('function helper() { return fs.readFileSync("a"); } return helper();')).toThrow(
      /node:fs\/promises/u,
    );
    expect(() => compileScript('const fn = fs.readFileSync; return fn("a");')).toThrow(/node:fs\/promises/u);
  });

  it('passes script Date timestamps to the imported promises module across realms', async () => {
    const utimes = vi.fn((path: string, atime: Date, mtime: Date) => [
      path,
      Date.prototype.getTime.call(atime),
      Date.prototype.getTime.call(mtime),
    ]);
    const resolveImport = vi.fn(async () => ({ kind: 'module' as const, id: 'node:fs/promises', exports: { utimes } }));
    const { result } = await run(
      `const fs = await import('node:fs/promises'); const now = new Date(1234000); return await fs.utimes('p', now, now);`,
      {},
      { resolveImport },
    );
    expect(result).toEqual({ ok: true, value: ['p', 1234000, 1234000] });
  });

  it('preserves error codes, Uint8Array round-trips, and Stats/Dirent predicates across the membrane', async () => {
    const fakeFs = {
      readFileSync: async (p: string) => {
        if (p === 'missing') {
          throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        }
        return new Uint8Array([104, 105]);
      },
      statSync: async () => ({
        size: 2,
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
      }),
      readdirSync: async () => [
        {
          name: 'a.txt',
          parentPath: '/repo',
          path: '/repo',
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
        },
      ],
    };
    const resolveImport = vi.fn(async () => ({
      kind: 'module' as const,
      id: 'node:fs',
      exports: { ...fakeFs, default: fakeFs },
    }));
    const { result } = await run(
      `const fs = await import('node:fs');
      const { readFileSync } = fs;
      const bytes = readFileSync('ok');
      const stat = fs.statSync('ok');
      const entries = fs.readdirSync('/repo', { withFileTypes: true });
      let errCode = '';
      try {
        fs.readFileSync('missing');
      } catch (e) {
        errCode = e.code;
      }
      return {
        bytes: Array.from(bytes),
        isFile: stat.isFile(),
        isDir: stat.isDirectory(),
        dirent: { name: entries[0].name, parentPath: entries[0].parentPath, isFile: entries[0].isFile() },
        errCode,
      };`,
      {},
      { resolveImport },
    );
    expect(result).toEqual({
      ok: true,
      value: {
        bytes: [104, 105],
        isFile: true,
        isDir: false,
        dirent: { name: 'a.txt', parentPath: '/repo', isFile: true },
        errCode: 'ENOENT',
      },
    });
  });
});
