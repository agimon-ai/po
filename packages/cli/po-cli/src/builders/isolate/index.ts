import type {
  PoIsolateErrorKind,
  PoIsolateRequest,
  PoIsolateResult,
  PoIsolateService,
} from '@agimon-ai/po-core/platform';
import { Data, Effect, Result } from 'effect';

import { cliHost } from '../../bin/hostBootstrap';
import { LimitReached, ScriptCompileError } from '../../dataTypes/isolateErrors';
import type { CompiledScript } from './compile';
import { createMembrane, type ScriptRealm } from './membrane';
import { GUARD_NAME, IMPORT_NAME } from './names';

class IsolateExecutionFailure extends Data.TaggedError('IsolateExecutionFailure')<{ readonly cause: unknown }> {}
interface LiveScriptRealm {
  readonly intrinsics: ScriptRealm;
  readonly builtins: ReadonlySet<string>;
  defineGlobal(name: string, value: unknown, enumerable?: boolean): void;
  installGuard(source: string, stop: unknown, deadline: number): void;
  compile(code: string, filename: string): (timeout?: number) => unknown;
}

/** Long asynchronous runs do not get an hours-long synchronous watchdog. */
const MAX_SYNC_TIMEOUT_MS = 5_000;
const SYNC_TIMEOUT_MARGIN_MS = 100;
/** Guards consult the host abort check this often; the deadline itself is checked on every call. */
const ABORT_CHECK_MASK = 1023;
const SCRIPT_FILE = 'script.js';

// Runs once per context before user code; captures `Date.now` so the script cannot tamper with it.
const PRELUDE = `(function (shouldStop, deadline) {
  'use strict';
  const now = Date.now;
  let tripped = false;
  let calls = 0;
  class LimitError extends Error {
    constructor() { super('Execution limit reached'); this.name = 'LimitError'; }
  }
  Object.defineProperty(globalThis, '${GUARD_NAME}', {
    value: function () {
      if (tripped || now() > deadline || ((++calls & ${ABORT_CHECK_MASK}) === 0 && shouldStop())) {
        tripped = true;
        throw new LimitError();
      }
    },
  });
})`;

function failure(
  kind: PoIsolateErrorKind,
  name: string,
  message: string,
  extra: { line?: number; stack?: string } = {},
): PoIsolateResult {
  return { ok: false, error: { kind, name, message, ...extra } };
}

/** A compiled body the run evaluated, by its vm filename; imported ones carry their id. */
type RunFiles = Map<string, { readonly id?: string; readonly compiled: CompiledScript }>;

/** The innermost stack frame in one of the run's files, as a line of that file's compiled code. */
function locate(stack: string, files: RunFiles) {
  for (const frame of stack.split('\n')) {
    for (const [filename, file] of files) {
      for (const prefix of [' ', '(']) {
        const at = frame.indexOf(`${prefix}${filename}:`);
        if (at < 0) continue;
        const line = Number(/^\d+/u.exec(frame.slice(at + prefix.length + filename.length + 1))?.[0]);
        if (line > 0) return { file, line };
      }
    }
  }
  return undefined;
}

function describe(error: unknown, files: RunFiles, aborted: boolean, deadlineMs: number): PoIsolateResult {
  if (error instanceof LimitReached) {
    return error.kind === 'timeout'
      ? failure('timeout', 'TimeoutError', `Script exceeded ${deadlineMs} ms.`)
      : failure('aborted', 'AbortError', 'Script was aborted.');
  }
  const record = (typeof error === 'object' && error !== null ? error : {}) as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    stack?: unknown;
  };
  if (record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' || record.name === 'LimitError') {
    return aborted
      ? failure('aborted', 'AbortError', 'Script was aborted.')
      : failure(
          'timeout',
          'TimeoutError',
          `Script exceeded ${record.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT' ? Math.min(deadlineMs, MAX_SYNC_TIMEOUT_MS) : deadlineMs} ms.`,
        );
  }
  const name = typeof record.name === 'string' ? record.name : 'Error';
  const message = typeof record.message === 'string' ? record.message : String(error);
  const stack = typeof record.stack === 'string' ? record.stack : '';
  const found = locate(stack, files);
  if (!found) return failure('error', name, message);
  const at = found.file.compiled.code.split('\n')[found.line - 1]?.trim().slice(0, 200) ?? '';
  const line = found.file.compiled.lineOf(found.line);
  if (found.file.id === undefined) {
    return failure('error', name, at ? `${message}\n    at: ${at}` : message, line === undefined ? {} : { line });
  }
  return failure('error', name, `${message}\n    at ${found.file.id}:${line ?? '?'}: ${at}`);
}

export interface NodeIsolateOptions {
  /** Synchronous tracker for main-thread compile/eval steps; must not await returned Promises. */
  trackSyncJob?: <T>(name: string, run: () => T) => T;
}

/** Runs one script on the main thread in a fresh `vm` context with guarded code and wrapped globals. */
async function runScript(
  createRealm: () => LiveScriptRealm,
  request: PoIsolateRequest,
  options?: NodeIsolateOptions,
): Promise<PoIsolateResult> {
  const trackSync = <T>(name: string, run: () => T): T =>
    options?.trackSyncJob ? options.trackSyncJob(name, run) : run();
  if (request.memoryLimitBytes !== undefined) {
    // ponytail: Node vm shares the host V8 heap and cannot enforce memoryLimitBytes; worker-thread isolation is the upgrade path.
    throw new Error(
      'Node vm isolate cannot enforce memoryLimitBytes; use a host with worker-thread or separate-heap isolation.',
    );
  }
  // Load rolldown's native binding and thread pool only on the first run.
  const { compileModule } = await import('./compile');
  const realm = createRealm();
  const files: RunFiles = new Map();
  let main: CompiledScript;
  try {
    main = trackSync('isolate_compile', () =>
      compileModule(request.source, 'main', { request, builtins: realm.builtins }),
    );
    files.set(SCRIPT_FILE, { compiled: main });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return failure('compile', error instanceof ScriptCompileError ? error.name : 'SyntaxError', message);
  }
  const membrane = createMembrane(realm.intrinsics, { deny: request.deny, onDiagnostic: request.onDiagnostic });
  const deadline = Date.now() + request.deadlineMs;
  let stopped = false;
  let lastYield = Date.now();
  let syncTimedOut = false;
  // A guarded callback resumed after an await has the same synchronous budget as the initial body.
  const heartbeat = setInterval(() => {
    lastYield = Date.now();
  }, 1_000);
  heartbeat.unref();
  const shouldStop = (): boolean => {
    syncTimedOut ||= Date.now() - lastYield > MAX_SYNC_TIMEOUT_MS;
    return stopped || syncTimedOut || request.signal.aborted || Date.now() > deadline;
  };
  const modules = new Map<string, unknown>();
  const imports = new Map<string, Promise<unknown>>();
  // Imported bodies share this context, its guard and deadline; each id compiles once per run.
  const loadImport = async (specifier: string): Promise<unknown> => {
    if (!request.resolveImport) throw new Error('import() is not available on this host.');
    if (shouldStop()) throw new Error('The exec run ended.');
    const resolved = await request.resolveImport(String(specifier));
    if (shouldStop()) throw new Error('The exec run ended.');
    const { id } = resolved;
    if (modules.has(id)) return modules.get(id);
    if (resolved.kind === 'module') {
      modules.set(id, resolved.exports);
      return resolved.exports;
    }
    let compiled: CompiledScript;
    try {
      compiled = trackSync('isolate_compile', () => compileModule(resolved.source, 'import'));
    } catch (error) {
      throw new SyntaxError(`${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    files.set(id, { id, compiled });
    const loaded = trackSync(
      'isolate_import_eval',
      () => realm.compile(compiled.code, id)() as Record<string, unknown>,
    );
    loaded.default = loaded;
    modules.set(id, loaded);
    return loaded;
  };
  const importScript = (specifier: unknown): Promise<unknown> => {
    const key = String(specifier);
    let pending = imports.get(key);
    if (!pending) {
      pending = loadImport(key);
      imports.set(key, pending);
      void pending.catch(() => imports.delete(key));
    }
    return pending;
  };
  try {
    trackSync('isolate_prelude', () => realm.installGuard(PRELUDE, membrane.wrap(shouldStop), deadline));
    realm.defineGlobal(IMPORT_NAME, membrane.wrap(importScript));
    for (const [name, value] of Object.entries(request.globals)) {
      realm.defineGlobal(name, membrane.wrap(value), true);
    }
    const waitForAbort = Effect.callback<never, LimitReached>((resume) => {
      const onAbort = (): void => {
        resume(Effect.fail(new LimitReached({ kind: 'aborted' })));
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
    const script = realm.compile(main.code, SCRIPT_FILE);
    const completion = trackSync(
      'isolate_sync_eval',
      () => script(Math.min(request.deadlineMs, MAX_SYNC_TIMEOUT_MS) + SYNC_TIMEOUT_MARGIN_MS) as Promise<unknown>,
    );
    completion.catch(() => undefined);
    const outcome = await cliHost.run(
      Effect.raceFirst(
        Effect.tryPromise({
          try: () => completion,
          catch: (cause) => new IsolateExecutionFailure({ cause }),
        }),
        Effect.raceFirst(
          waitForAbort,
          Effect.sleep(request.deadlineMs).pipe(Effect.andThen(Effect.fail(new LimitReached({ kind: 'timeout' })))),
        ),
      ).pipe(Effect.result),
    );
    if (Result.isFailure(outcome)) {
      throw outcome.failure._tag === 'LimitReached' ? outcome.failure : outcome.failure.cause;
    }
    const value = outcome.success;
    if (shouldStop()) throw new LimitReached({ kind: request.signal.aborted ? 'aborted' : 'timeout' });
    return { ok: true, value: membrane.exportValue(value) };
  } catch (error) {
    if (request.onUncaught) membrane.reportUncaught(error, request.onUncaught);
    return describe(error, files, request.signal.aborted, syncTimedOut ? MAX_SYNC_TIMEOUT_MS : request.deadlineMs);
  } finally {
    stopped = true;
    clearInterval(heartbeat);
    membrane.end();
  }
}

export { createQuickJsIsolate, runQuickJsScript } from './quickjs';

/** Node binding of `po/isolate`: live objects on the main thread, guarded against runaway loops. */
export function createLiveIsolate(createRealm: () => LiveScriptRealm, options?: NodeIsolateOptions): PoIsolateService {
  return { abiVersion: 1, liveObjects: true, run: (request) => runScript(createRealm, request, options) };
}
