import type {
  PoIsolateErrorKind,
  PoIsolateRequest,
  PoIsolateResult,
  PoIsolateService,
} from '@agimon-ai/po-core/platform';
import { Deferred, Effect, Exit } from 'effect';
import {
  newQuickJSWASMModule,
  type QuickJSContext,
  type QuickJSDeferredPromise,
  type QuickJSHandle,
  type QuickJSWASMModule,
} from 'quickjs-emscripten';

import { cliHost } from '../../bin/hostBootstrap';
const MIB = 1024 * 1024;
const DEFAULT_MEMORY_LIMIT_BYTES = 32 * MIB;
const MAX_STACK_BYTES = 512 * 1024;
const MAX_PENDING_CALLS = 64;
const MAX_TOTAL_HOST_CALLS = 64;
const MAX_JSON_BYTES = MIB;
const SCRIPT_FILE = 'script.js';
const LINE_OFFSET = 1;
const COMPILE_HINT = 'Remote code mode accepts plain JavaScript, not TypeScript.';
const IMPORT_UNAVAILABLE = 'import() is not available in remote code mode.';
const STATIC_IMPORT = /^\s*import\s+[\w{*]/mu;

type Shape = number | { readonly [key: string]: Shape };
type HostFunction = (...args: unknown[]) => unknown;

interface GuestError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  readonly metadata?: string;
}

const PRELUDE = [
  '(function (bridge, shapes, sources) {',
  'delete globalThis.__po_g;',
  'const stringify = JSON.stringify, parse = JSON.parse, freeze = Object.freeze, entries = Object.entries, define = Object.defineProperty;',
  'const replacer = (key, value) => { const type = typeof value;',
  "if (type === 'function' || type === 'symbol') throw new TypeError('A ' + type + ' is not JSON-serializable');",
  'return value; };',
  "const bind = (shape) => typeof shape === 'number'",
  '? async (...args) => { try { const out = await bridge(shape, stringify(args, replacer)); return out === undefined ? undefined : parse(out); }',
  'catch (error) { const thrown = error instanceof Error ? error : new Error(String(error));',
  'if (typeof thrown.__po_metadata === "string") { const metadata = parse(thrown.__po_metadata); delete thrown.__po_metadata;',
  'for (const [key, value] of entries(metadata)) define(thrown, key, { value, enumerable: true, configurable: true, writable: true }); } throw thrown; } }',
  ': freeze(Object.fromEntries(entries(shape).map(([key, value]) => [key, bind(value)])));',
  'const values = Object.create(null);',
  'for (const [name, shape] of entries(shapes)) { values[name] = bind(shape);',
  'Object.defineProperty(globalThis, name, { get: () => values[name], enumerable: true, configurable: false }); }',
  'for (const [name] of entries(shapes)) if (Object.hasOwn(sources, name)) values[name] = (0, eval)("(" + sources[name] + ")")(values[name]);',
  'return (value) => value === undefined ? undefined : stringify(value, replacer);',
  '})',
].join(' ');

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

function failure(kind: PoIsolateErrorKind, name: string, message: string, extra?: { line?: number; stack?: string }) {
  return { ok: false, error: { kind, name, message, ...extra } } as const satisfies PoIsolateResult;
}

const UNAVAILABLE = failure('error', 'Unavailable', 'Remote code mode QuickJS runtime is not available on this host');

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function hostReplacer(_key: string, value: unknown): unknown {
  const type = typeof value;
  if (type === 'bigint' || type === 'function' || type === 'symbol')
    throw new TypeError(`A ${type} is not JSON-serializable`);
  return value;
}

function describeGlobals(globals: PoIsolateRequest['globals']) {
  const functions: HostFunction[] = [];
  const shapeOf = (value: unknown): Shape | undefined => {
    if (typeof value === 'function') return functions.push(value as HostFunction) - 1;
    if (!isPlainObject(value)) return undefined;
    const shape: Record<string, Shape> = {};
    for (const [key, member] of Object.entries(value)) {
      const memberShape = shapeOf(member);
      if (memberShape === undefined) return undefined;
      shape[key] = memberShape;
    }
    return shape;
  };
  const shapes: Record<string, Shape> = {};
  for (const [name, value] of Object.entries(globals)) {
    const shape = shapeOf(value);
    if (shape === undefined) return { refused: name } as const;
    shapes[name] = shape;
  }
  return { functions, shapes } as const;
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

function lineOf(stack: string | undefined): number | undefined {
  const match = stack?.match(/script\.js:(\d+)/u);
  if (match === null || match === undefined) return undefined;
  const line = Number(match[1]) - LINE_OFFSET;
  return line >= 1 ? line : undefined;
}

function toHostError(error: unknown): GuestError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  try {
    const properties = Object.entries(Object.getOwnPropertyDescriptors(error))
      .filter(
        ([key, descriptor]) =>
          descriptor.enumerable &&
          'value' in descriptor &&
          !['name', 'message', 'stack', 'constructor', '__proto__', 'prototype'].includes(key),
      )
      .map(([key, descriptor]) => [key, descriptor.value]);
    const metadata = JSON.stringify(Object.fromEntries(properties), hostReplacer);
    if (byteLength(metadata) > MAX_JSON_BYTES)
      return { name: 'RangeError', message: 'Host error metadata exceeds 1 MiB as JSON' };
    return { name: error.name, message: error.message, metadata };
  } catch (metadataError) {
    return { name: 'TypeError', message: `Host error metadata is not JSON-serializable: ${String(metadataError)}` };
  }
}

function scriptSource(shapes: Record<string, Shape>, source: string, guestSources: Readonly<Record<string, string>>) {
  return (
    `'use strict'; (async () => { ` +
    `const __po_done = (${PRELUDE})(globalThis.__po_g, ${JSON.stringify(shapes)}, ${JSON.stringify(guestSources)}); ` +
    `return __po_done(await (async () => {\n${source}\n})()); })()`
  );
}

/**
 * Runs one bounded foreground JavaScript snippet in a dedicated QuickJS WASM instance.
 * Each run owns its own WASM module so an interrupted or OOM run never poisons concurrent runs.
 */
export async function runQuickJsScript(request: PoIsolateRequest): Promise<PoIsolateResult> {
  const deadlineMs = Math.max(1, request.deadlineMs);
  const deadline = Date.now() + deadlineMs;
  const stopReason = (): 'aborted' | 'timeout' | undefined =>
    request.signal.aborted ? 'aborted' : Date.now() > deadline ? 'timeout' : undefined;
  const stopped = (kind: 'aborted' | 'timeout') =>
    kind === 'timeout'
      ? failure('timeout', 'TimeoutError', `Script exceeded ${deadlineMs} ms.`)
      : failure('aborted', 'AbortError', 'Script was aborted.');
  if (request.signal.aborted) return stopped('aborted');

  const globals = describeGlobals(request.globals);
  if ('refused' in globals)
    return failure(
      'error',
      'TypeError',
      `Global "${globals.refused}" is not a JSON function; live objects are not available in remote code mode`,
    );

  let quickjs: QuickJSWASMModule;
  try {
    quickjs = await newQuickJSWASMModule();
  } catch (error) {
    request.onDiagnostic?.(`QuickJS failed to load: ${String(error)}`);
    return UNAVAILABLE;
  }

  let runtime: ReturnType<QuickJSWASMModule['newRuntime']>;
  try {
    runtime = quickjs.newRuntime();
  } catch (error) {
    const { name, message } = toHostError(error);
    return failure('error', name, message);
  }

  let vm: QuickJSContext | undefined;
  let evaluation: QuickJSHandle | undefined;
  let disposed = false;
  let poisoned = false;
  let pending = 0;
  let totalCalls = 0;
  // Keep bounded, run-local identities, never guest-visible tags or message comparisons.
  const hostErrors: { handle: QuickJSHandle; original: unknown }[] = [];
  let overflow = false;
  const deferreds = new Set<QuickJSDeferredPromise>();

  try {
    const memoryLimit =
      request.memoryLimitBytes === undefined
        ? DEFAULT_MEMORY_LIMIT_BYTES
        : Math.min(Math.max(1, request.memoryLimitBytes), DEFAULT_MEMORY_LIMIT_BYTES);
    runtime.setMemoryLimit(memoryLimit);
    runtime.setMaxStackSize(MAX_STACK_BYTES);
    runtime.setModuleLoader(() => ({ error: new Error(IMPORT_UNAVAILABLE) }));
    runtime.setInterruptHandler(() => {
      if (stopReason() === undefined) return false;
      poisoned = true;
      return true;
    });
    const context = runtime.newContext();
    vm = context;

    const jobFailed = Deferred.makeUnsafe<GuestError>();
    const failJob = (error: GuestError): void => {
      Deferred.doneUnsafe(jobFailed, Exit.succeed(error));
    };
    const pump = () => {
      if (disposed) return;
      const jobs = runtime.executePendingJobs();
      if (jobs.error) failJob(jobs.error.consume((error) => readGuestError(context, error)));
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
      const fn = globals.functions[context.getNumber(idHandle)];
      const args = context.getString(argsHandle);
      let admitted = false;
      void Promise.resolve()
        .then(() => {
          if (fn === undefined) throw new TypeError('Unknown host function');
          if (totalCalls >= MAX_TOTAL_HOST_CALLS)
            throw new RangeError(`Host call limit reached (at most ${MAX_TOTAL_HOST_CALLS} calls per script)`);
          if (pending >= MAX_PENDING_CALLS)
            throw new RangeError(`Too many pending host calls (at most ${MAX_PENDING_CALLS})`);
          if (byteLength(args) > MAX_JSON_BYTES) throw new RangeError('Host call arguments exceed 1 MiB as JSON');
          admitted = true;
          totalCalls += 1;
          pending += 1;
          return fn(...(JSON.parse(args) as unknown[]));
        })
        .then((value) => {
          const json = value === undefined ? undefined : JSON.stringify(value, hostReplacer);
          if (json !== undefined && byteLength(json) > MAX_JSON_BYTES)
            throw new RangeError('Host call result exceeds 1 MiB as JSON');
          return json;
        })
        .then(
          (json) => settle(undefined, json),
          (error: unknown) => settle(toHostError(error), undefined, error),
        )
        .finally(() => {
          if (admitted) pending -= 1;
        })
        .catch((error: unknown) => {
          const message = error instanceof Error ? error.message : String(error);
          request.onDiagnostic?.(`Host call bridge failed: ${message}`);
          if (!disposed) failJob({ name: 'Error', message });
        });
      return deferred.handle.dup();
    });
    context.setProp(context.global, '__po_g', bridge);
    bridge.dispose();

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

    const waitForAbort = Effect.callback<'aborted'>((resume) => {
      const onAbort = (): void => {
        resume(Effect.succeed('aborted'));
      };
      if (request.signal.aborted) {
        onAbort();
        return;
      }
      request.signal.addEventListener('abort', onAbort, { once: true });
      return Effect.sync(() => {
        request.signal.removeEventListener('abort', onAbort);
      });
    });
    const outcome = await cliHost.run(
      Effect.raceFirst(
        Effect.promise(() => completion).pipe(Effect.map((result) => ({ type: 'done', result }) as const)),
        Effect.raceFirst(
          Deferred.await(jobFailed).pipe(Effect.map((error) => ({ type: 'job', error }) as const)),
          Effect.raceFirst(
            waitForAbort.pipe(Effect.map((kind) => ({ type: 'stop', kind }) as const)),
            Effect.sleep(Math.max(0, deadline - Date.now())).pipe(
              Effect.as({ type: 'stop', kind: 'timeout' } as const),
            ),
          ),
        ),
      ),
    );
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
    try {
      for (const entry of hostErrors) entry.handle.dispose();
      for (const deferred of deferreds) deferred.dispose();
      deferreds.clear();
      if (evaluation?.alive) evaluation.dispose();
      vm?.dispose();
      if (!poisoned) runtime.dispose();
    } catch (error) {
      // Dedicated WASM instance per run: report teardown failures after an interrupt without masking the run outcome.
      const message = error instanceof Error ? error.message : String(error);
      request.onDiagnostic?.(`QuickJS teardown failed: ${message}`);
    }
  }
}

/** Bounded separate-heap QuickJS binding for remote MCP code mode on Node. */
export function createQuickJsIsolate(): PoIsolateService {
  return { abiVersion: 1, liveObjects: false, run: runQuickJsScript };
}
