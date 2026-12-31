// The edge `po/isolate`: a QuickJS sandbox with its own heap. Scripts are plain JavaScript and see
// only JSON-in, JSON-out host functions, bound through the deferred-promise bridge of po-computer-use.
import type {
  PoIsolateErrorKind,
  PoIsolateRequest,
  PoIsolateResult,
  PoIsolateService,
} from '@agimon-ai/po-core/platform';
import type { QuickJSContext, QuickJSDeferredPromise, QuickJSHandle, QuickJSWASMModule } from 'quickjs-emscripten';

import {
  bindGlobals,
  byteLength,
  failure,
  type GuestError,
  type IsolateBridge,
  MAX_JSON_BYTES,
  type Shape,
  toHostError,
  UNAVAILABLE,
} from './isolateBridge';
import { loadQuickJs } from './quickjs';

const MIB = 1024 * 1024;
const DEFAULT_MEMORY_LIMIT_BYTES = 32 * MIB;
const MAX_STACK_BYTES = 512 * 1024;
const MAX_PENDING_CALLS = 64;
const SCRIPT_FILE = 'script.js';
/** The wrapper puts one line before the submitted source. */
const LINE_OFFSET = 1;
const COMPILE_HINT =
  'The edge accepts JavaScript, not TypeScript. Remove type annotations and correct the syntax before retrying.';
const IMPORT_UNAVAILABLE = 'import() is not available on this host.';
const STATIC_IMPORT = /^\s*import\s+[\w{*]/mu;

/**
 * Runs once per context before the script: it captures the bridge, deletes it from the global
 * object and binds each namespace only on first access. Capture the built-ins used by lazy getters
 * before guest code can change them. Trusted facades still initialize in admission order.
 */
const PRELUDE = [
  '(function (bridge, shapes, sources) {',
  'delete globalThis.__po_g;',
  'const stringify = JSON.stringify, parse = JSON.parse, freeze = Object.freeze, entries = Object.entries, define = Object.defineProperty;',
  'const replacer = (key, value) => { const type = typeof value;',
  "if (type === 'function' || type === 'symbol') throw new TypeError('A ' + type + ' is not JSON-serializable');",
  'return value; };',
  'const keys = Object.keys, has = Object.hasOwn;',
  'const bind = (shape) => {',
  'if (typeof shape !== "number") { const names = keys(shape);',
  'for (let i = 0; i < names.length; i++) { const k = names[i]; shape[k] = bind(shape[k]); } return freeze(shape); }',
  'return async (...args) => { try { const out = await bridge(shape, stringify(args, replacer)); return out === undefined ? undefined : parse(out); }',
  'catch (error) { if (typeof error.__po_metadata === "string") { const metadata = parse(error.__po_metadata); delete error.__po_metadata;',
  'for (const [key, value] of entries(metadata)) define(error, key, { value, enumerable: true, configurable: true, writable: true }); } throw error; } }',
  '};',
  'const values = Object.create(null), names = keys(shapes);',
  'for (const name of names) define(globalThis, name, { enumerable: true,',
  'get: () => has(values, name) ? values[name] : (values[name] = bind(shapes[name])) });',
  'for (const name of names) if (has(sources, name)) values[name] = (0, eval)("(" + sources[name] + ")")(globalThis[name]);',
  'return (value) => value === undefined ? undefined : stringify(value, replacer);',
  '})',
].join(' ');

/**
 * QuickJS has no Intl, yet scripts reach for it to read a wall clock in a time zone. This runs first,
 * captures the synchronous `__po_intl` host call, deletes it, and defines `Intl.DateTimeFormat` and the
 * `Date#toLocale*String` methods over the host's own Intl. Only JSON crosses.
 */
const INTL_PRELUDE = [
  '(function (host) {',
  'delete globalThis.__po_intl;',
  'const { stringify, parse } = JSON, define = Object.defineProperty, errors = { RangeError, TypeError };',
  'const call = (op, locales, options, time) => { const out = parse(host(stringify([op, locales, options, time])));',
  'if (out.error) throw new (errors[out.error.name] ?? Error)(out.error.message); return out.value; };',
  'const timeOf = (date) => date === undefined ? Date.now() : Number(date);',
  'function DateTimeFormat(locales, options) { if (!new.target) return new DateTimeFormat(locales, options);',
  "const resolved = call('resolvedOptions', locales, options);",
  "define(this, 'format', { value: (date) => call('format', locales, options, timeOf(date)) });",
  "define(this, 'formatToParts', { value: (date) => call('formatToParts', locales, options, timeOf(date)) });",
  "define(this, 'resolvedOptions', { value: () => ({ ...resolved }) }); }",
  "define(DateTimeFormat, 'supportedLocalesOf', { value: (locales) => call('supportedLocalesOf', locales) });",
  "define(globalThis, 'Intl', { value: Object.freeze({ DateTimeFormat }), writable: true, configurable: true });",
  "for (const name of ['toLocaleString', 'toLocaleDateString', 'toLocaleTimeString'])",
  'define(Date.prototype, name, { value: function (locales, options) { return call(name, locales, options, this.getTime()); },',
  'writable: true, configurable: true });',
  '})',
].join(' ');

/** One `__po_intl` call: `[op, locales, options, epochMs]` in, `{ value }` or `{ error }` out. */
function intlCall(json: string): string {
  try {
    if (byteLength(json) > MAX_JSON_BYTES) throw new RangeError('Intl arguments exceed 1 MiB as JSON');
    const [op, rawLocales, rawOptions, time] = JSON.parse(json) as [string, unknown, unknown, number | null];
    const locales = (rawLocales ?? undefined) as Intl.LocalesArgument;
    const options = (rawOptions ?? undefined) as Intl.DateTimeFormatOptions | undefined;
    // An invalid Date crosses as null; it must stay invalid, not become the epoch.
    const at = time ?? Number.NaN;
    let value: unknown;
    switch (op) {
      case 'resolvedOptions':
        value = new Intl.DateTimeFormat(locales, options).resolvedOptions();
        break;
      case 'format':
        value = new Intl.DateTimeFormat(locales, options).format(at);
        break;
      case 'formatToParts':
        value = new Intl.DateTimeFormat(locales, options).formatToParts(at);
        break;
      case 'supportedLocalesOf':
        value = Intl.DateTimeFormat.supportedLocalesOf(locales as string | string[] | undefined);
        break;
      case 'toLocaleString':
        value = new Date(at).toLocaleString(locales, options);
        break;
      case 'toLocaleDateString':
        value = new Date(at).toLocaleDateString(locales, options);
        break;
      case 'toLocaleTimeString':
        value = new Date(at).toLocaleTimeString(locales, options);
        break;
      default:
        throw new TypeError(`Unknown Intl operation ${String(op)}`);
    }
    return JSON.stringify({ value });
  } catch (error) {
    const { name, message } = error instanceof Error ? error : { name: 'Error', message: String(error) };
    return JSON.stringify({ error: { name, message } });
  }
}

function readGuestError(vm: QuickJSContext, handle: QuickJSHandle): GuestError {
  try {
    const dumped = vm.dump(handle) as unknown;
    if (dumped !== null && typeof dumped === 'object' && 'message' in dumped) {
      const { name, message, stack } = dumped as { name?: unknown; message?: unknown; stack?: unknown };
      return {
        name: typeof name === 'string' ? name : 'Error',
        message: String(message),
        ...(typeof stack === 'string' ? { stack } : {}),
      };
    }
    return { name: 'Error', message: typeof dumped === 'string' ? dumped : JSON.stringify(dumped) };
  } catch (error) {
    return { name: 'Error', message: `Unreadable script error: ${String(error)}` };
  }
}

/** 1-based line in the submitted source, from a QuickJS stack frame such as `(script.js:3:5)`. */
function lineOf(stack: string | undefined): number | undefined {
  const match = stack?.match(/script\.js:(\d+)/u);
  if (match === null || match === undefined) return undefined;
  const line = Number(match[1]) - LINE_OFFSET;
  return line >= 1 ? line : undefined;
}

/** Hands out one shared wasm instance and replaces it once a run reports it unsafe to reuse. */
interface ModuleCache {
  get(): Promise<QuickJSWASMModule>;
  discard(module: QuickJSWASMModule): void;
}

function moduleCache(load: () => Promise<QuickJSWASMModule>): ModuleCache {
  let current: Promise<QuickJSWASMModule> | undefined;
  let currentModule: QuickJSWASMModule | undefined;
  return {
    get() {
      current ??= load().then(
        (module) => {
          currentModule = module;
          return module;
        },
        (error: unknown) => {
          current = undefined;
          throw error;
        },
      );
      return current;
    },
    discard(module) {
      if (module !== currentModule) return;
      current = undefined;
      currentModule = undefined;
    },
  };
}

async function runQuickJs(
  cache: ModuleCache,
  request: Omit<PoIsolateRequest, 'globals'>,
  globals: IsolateBridge,
): Promise<PoIsolateResult> {
  const deadline = Date.now() + request.deadlineMs;
  const stopReason = (): PoIsolateErrorKind | undefined =>
    request.signal.aborted ? 'aborted' : Date.now() >= deadline ? 'timeout' : undefined;
  const stopped = (kind: PoIsolateErrorKind) =>
    kind === 'aborted'
      ? failure('aborted', 'AbortError', 'The script was aborted')
      : failure(
          'timeout',
          'TimeoutError',
          `The script did not finish within ${request.deadlineMs} ms. Check for completed writes before retrying. Split the work into smaller calls.`,
        );
  if (request.signal.aborted) return stopped('aborted');

  let quickjs: QuickJSWASMModule;
  try {
    quickjs = await cache.get();
  } catch (error) {
    request.onDiagnostic?.(`QuickJS failed to load: ${String(error)}`);
    return UNAVAILABLE;
  }

  // Set once the interrupt handler fires or dispose fails; that wasm instance is then replaced.
  let poisoned = false;
  let runtime: ReturnType<QuickJSWASMModule['newRuntime']>;
  try {
    runtime = quickjs.newRuntime();
  } catch (error) {
    cache.discard(quickjs);
    const { name, message } = toHostError(error);
    return failure('error', name, message);
  }
  let vm: QuickJSContext | undefined;
  let evaluation: QuickJSHandle | undefined;
  let disposed = false;
  let pending = 0;
  // Keep bounded, run-local identities, never guest-visible tags or message comparisons.
  const hostErrors: { handle: QuickJSHandle; original: unknown }[] = [];
  let overflow = false;
  const deferreds = new Set<QuickJSDeferredPromise>();
  try {
    runtime.setMemoryLimit(request.memoryLimitBytes ?? DEFAULT_MEMORY_LIMIT_BYTES);
    runtime.setMaxStackSize(MAX_STACK_BYTES);
    runtime.setModuleLoader(() => ({ error: new Error(IMPORT_UNAVAILABLE) }));
    runtime.setInterruptHandler(() => {
      if (stopReason() === undefined) return false;
      poisoned = true;
      return true;
    });
    const context = runtime.newContext();
    vm = context;

    // A job that fails outside the script's own promise chain (an interrupt, say) ends the run.
    const jobFailed = Promise.withResolvers<GuestError>();
    const pump = () => {
      if (disposed) return;
      const jobs = runtime.executePendingJobs();
      if (jobs.error) jobFailed.resolve(jobs.error.consume((error) => readGuestError(context, error)));
    };

    const bridge = context.newFunction('__po_g', (idHandle, argsHandle) => {
      const deferred = context.newPromise();
      deferreds.add(deferred);
      const settle = (error: GuestError | undefined, json?: string, original?: unknown) => {
        if (disposed) return;
        if (error)
          context.newError(error).consume((handle) => {
            if (error.metadata !== undefined)
              context
                .newString(error.metadata)
                .consume((metadata) => context.setProp(handle, '__po_metadata', metadata));
            if (request.onUncaught) {
              if (hostErrors.length < 64) hostErrors.push({ handle: handle.dup(), original });
              else overflow = true;
            }
            deferred.reject(handle);
          });
        else if (json === undefined) deferred.resolve(context.undefined);
        else context.newString(json).consume((handle) => deferred.resolve(handle));
        deferred.dispose();
        deferreds.delete(deferred);
        pump();
      };
      const id = context.getNumber(idHandle);
      const args = context.getString(argsHandle);
      // Settle asynchronously, even for refusals: the guest needs the promise handle first.
      let admitted = false;
      void Promise.resolve()
        .then(() => {
          if (pending >= MAX_PENDING_CALLS)
            throw new RangeError(`Too many pending host calls (at most ${MAX_PENDING_CALLS})`);
          if (byteLength(args) > MAX_JSON_BYTES) throw new RangeError('Host call arguments exceed 1 MiB as JSON');
          admitted = true;
          pending += 1;
          return globals.invoke(id, args);
        })
        .then(
          (reply) => (reply.error ? settle(reply.error, undefined, reply.original) : settle(undefined, reply.json)),
          (error: unknown) => settle(toHostError(error), undefined, error),
        )
        .finally(() => {
          if (admitted) pending -= 1;
        })
        .catch((error: unknown) => request.onDiagnostic?.(`Host call bridge failed: ${String(error)}`));
      return deferred.handle.dup();
    });
    context.setProp(context.global, '__po_g', bridge);
    bridge.dispose();
    const intl = context.newFunction('__po_intl', (argsHandle) =>
      context.newString(intlCall(context.getString(argsHandle))),
    );
    context.setProp(context.global, '__po_intl', intl);
    intl.dispose();

    const evaluated = context.evalCode(
      scriptSource(globals.shapes, request.source, request.guestSources ?? {}),
      SCRIPT_FILE,
      { type: 'global' },
    );
    if (evaluated.error) {
      const error = evaluated.error.consume((handle) => readGuestError(context, handle));
      const reason = stopReason();
      if (reason) return stopped(reason);
      if (error.name === 'SyntaxError')
        return failure(
          'compile',
          error.name,
          `${error.message}. ${STATIC_IMPORT.test(request.source) ? IMPORT_UNAVAILABLE : COMPILE_HINT}`,
          {
            line: lineOf(error.stack),
            ...(error.stack ? { stack: error.stack } : {}),
          },
        );
      return failure('error', error.name, error.message, { line: lineOf(error.stack) });
    }
    evaluation = evaluated.value;
    const completion = context.resolvePromise(evaluation);
    pump();

    // QuickJS yields while a host call is pending. Only its settlement pumps the guest again.
    const stop = Promise.withResolvers<PoIsolateErrorKind>();
    const onAbort = () => stop.resolve('aborted');
    const timer = setTimeout(() => stop.resolve('timeout'), Math.max(0, deadline - Date.now()));
    request.signal.addEventListener('abort', onAbort, { once: true });
    if (request.signal.aborted) onAbort();
    const outcome = await Promise.race([
      completion.then((result) => ({ type: 'done', result }) as const),
      jobFailed.promise.then((error) => ({ type: 'job', error }) as const),
      stop.promise.then((kind) => ({ type: 'stop', kind }) as const),
    ]).finally(() => {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', onAbort);
    });
    if (outcome.type === 'stop') return stopped(outcome.kind);
    const reason = stopReason();
    if (outcome.type === 'job') {
      if (reason) return stopped(reason);
      return failure('error', outcome.error.name, outcome.error.message, { line: lineOf(outcome.error.stack) });
    }
    if (outcome.result.error) {
      const error = outcome.result.error.consume((handle) => {
        if (!reason && request.onUncaught) {
          const host = hostErrors.find((entry) => context.eq(entry.handle, handle));
          if (host) request.onUncaught('host', host.original);
          else if (!overflow) request.onUncaught('script', undefined);
        }
        return readGuestError(context, handle);
      });
      if (reason) return stopped(reason);
      return failure('error', error.name, error.message, {
        line: lineOf(error.stack),
        ...(error.stack ? { stack: error.stack } : {}),
      });
    }
    const json = outcome.result.value.consume((handle) =>
      context.typeof(handle) === 'string' ? context.getString(handle) : undefined,
    );
    if (json === undefined) return { ok: true, value: undefined };
    if (byteLength(json) > MAX_JSON_BYTES)
      return failure('error', 'RangeError', 'The script result exceeds 1 MiB as JSON');
    return { ok: true, value: JSON.parse(json) as unknown };
  } catch (error) {
    const reason = stopReason();
    if (reason) return stopped(reason);
    const { name, message } = toHostError(error);
    return failure('error', name, message);
  } finally {
    disposed = true;
    // ponytail: interrupting a suspended async job can leave QuickJS objects that JS_FreeRuntime
    // asserts on, which aborts the whole wasm instance. Ceiling: any interrupted or failed dispose
    // throws the instance away (about one wasm instantiation per timeout or abort), and a run
    // sharing that instance at that moment fails too. Upgrade path: root-cause the leak upstream.
    try {
      for (const entry of hostErrors) entry.handle.dispose();
      for (const deferred of deferreds) deferred.dispose();
      deferreds.clear();
      if (evaluation?.alive) evaluation.dispose();
      vm?.dispose();
      runtime.dispose();
    } catch (error) {
      poisoned = true;
      request.onDiagnostic?.(`QuickJS dispose failed; replacing the wasm instance: ${String(error)}`);
    }
    if (poisoned) cache.discard(quickjs);
  }
}

/** The submitted async function body, wrapped so its JSON result is what the evaluation resolves to. */
function scriptSource(
  shapes: Record<string, Shape>,
  source: string,
  guestSources: Readonly<Record<string, string>>,
): string {
  // Everything before the source sits on line 1, so source line N is script line N + LINE_OFFSET.
  const prelude = `(${PRELUDE})(globalThis.__po_g, JSON.parse(${JSON.stringify(JSON.stringify(shapes))}), ${JSON.stringify(guestSources)})`;
  return `(${INTL_PRELUDE})(globalThis.__po_intl); ((__po_finish) => (async () => {\n${source}\n})().then(__po_finish))(${prelude})`;
}

/**
 * The edge isolate. `load` supplies the QuickJS wasm module; when it cannot load, every run
 * resolves an `Unavailable` error instead of throwing.
 */
export function createQuickJsIsolate(load: () => Promise<QuickJSWASMModule> = loadQuickJs): PoIsolateService {
  const run = quickJsRunner(load);
  return {
    abiVersion: 1,
    liveObjects: false,
    async run(request) {
      if (request.signal.aborted) return failure('aborted', 'AbortError', 'The script was aborted');
      const globals = bindGlobals(request);
      return 'ok' in globals ? globals : run(request, globals);
    },
  };
}

export function quickJsRunner(load = loadQuickJs) {
  const cache = moduleCache(load);
  return (request: Omit<PoIsolateRequest, 'globals'>, bridge: IsolateBridge) => runQuickJs(cache, request, bridge);
}

export function createSessionIsolate(_objectId: string) {
  return createQuickJsIsolate();
}
