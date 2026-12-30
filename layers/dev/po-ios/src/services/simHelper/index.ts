import { Cause, Cache, Deferred, Effect, Semaphore } from 'effect';

import {
  HELPER_MAX_LINE_CHARS,
  HELPER_MAX_RESTARTS,
  HELPER_PROTOCOL_VERSION,
  HELPER_RESTART_WINDOW_MS,
  HELPER_TIMEOUT_MS,
  IOS_ERROR_CODES,
} from '../../constants/ios';
import { IosError, type IosErrorCode } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import type { HelperAction, HelperObservation, HelperProbe, LineProcess, SimHelper, SimHelperOptions } from './type';

interface Pending {
  target: LineProcess;
  reply: Deferred.Deferred<unknown, IosError>;
}

interface Reply {
  id?: unknown;
  ok?: unknown;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
}

const unavailable = (reason: string) => new IosError({ code: 'IOS_HELPER_UNAVAILABLE', reason });

function replyError(error: Reply['error']): IosError {
  const code = typeof error?.code === 'string' ? error.code : '';
  const message = typeof error?.message === 'string' ? error.message : 'The iOS helper failed.';
  return (IOS_ERROR_CODES as readonly string[]).includes(code)
    ? new IosError({ code: code as IosErrorCode, reason: message })
    : unavailable(`${code ? `${code}: ` : ''}${message}`);
}

/**
 * Client for the resident Swift helper. Requests dispatch in order, matched by id. A timeout stops the process;
 * restart waits for its observed exit, at most three starts in five minutes. A protocol mismatch rebuilds once.
 */
export function createSimHelper(options: SimHelperOptions): SimHelper {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? HELPER_TIMEOUT_MS;
  const pending = new Map<number, Pending>();
  const starts: number[] = [];
  // Line listeners are synchronous. Join their diagnostics after process exit, before releasing the helper.
  const diagnostics = new Set<Promise<unknown>>();
  const warn = (message: string) => {
    const job = options.invocation.runExit(Effect.logWarning(message));
    diagnostics.add(job);
    void job.then(
      () => diagnostics.delete(job),
      () => diagnostics.delete(job),
    );
  };
  let current: LineProcess | undefined;
  let running: { child: LineProcess; probe: HelperProbe } | undefined;
  let starting = false;
  let stopping = Promise.resolve();
  let writes = Semaphore.makeUnsafe(1);
  let nextId = 1;
  let disposed = false;

  const take = (id: number) => {
    const entry = pending.get(id);
    if (entry !== undefined) {
      pending.delete(id);
    }
    return entry;
  };

  const failAll = (error: IosError, target?: LineProcess) => {
    for (const [id, entry] of pending) {
      if (target === undefined || entry.target === target) {
        pending.delete(id);
        Deferred.doneUnsafe(entry.reply, Effect.fail(error));
      }
    }
  };

  const stop = (target: LineProcess, error = unavailable('The iOS helper stopped; it restarts on the next call.')) => {
    if (current === target) {
      current = undefined;
      running = undefined;
    }
    stopping = Promise.all([stopping, target.kill()]).then(() => undefined);
    failAll(error, target);
    return stopping;
  };

  const send = (target: LineProcess, op: string, udid: string | undefined, params: object, signal?: AbortSignal) => {
    const request = Effect.gen(function* () {
      if (disposed || current !== target) return yield* Effect.fail(unavailable('The iOS helper is not running.'));
      const id = nextId++;
      const reply = yield* Deferred.make<unknown, IosError>();
      pending.set(id, { target, reply });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          pending.delete(id);
        }),
      );
      // Race process death against dispatch too: Xcode lookup may still be blocked.
      const dispatch = Effect.andThen(
        writes.withPermits(1)(
          Effect.gen(function* () {
            const developerDir = yield* Effect.tryPromise({
              try: options.developerDir,
              catch: (cause) => new Cause.UnknownError(cause),
            });
            if (current === target && pending.has(id))
              yield* Effect.try({
                try: () =>
                  target.write(
                    JSON.stringify({
                      v: HELPER_PROTOCOL_VERSION,
                      id,
                      op,
                      ...(udid === undefined ? {} : { udid }),
                      deviceSet: options.deviceSet,
                      developerDir,
                      params,
                    }),
                  ),
                catch: (cause) => new Cause.UnknownError(cause),
              });
          }),
        ),
        Effect.never,
      );
      return yield* Effect.raceFirst(Deferred.await(reply), dispatch);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () =>
          Effect.suspend(() => {
            const error = unavailable(
              'The iOS helper did not answer ' +
                op +
                ' within ' +
                String(timeoutMs) +
                ' ms. It restarts on the next call.',
            );
            if (current === target) void stop(target, error);
            return Effect.fail(error);
          }),
      }),
    );
    return invokeIos(options.invocation, request, signal);
  };

  const launch = Effect.fnUntraced(function* (rebuild: boolean) {
    const recent = starts.filter((started) => now() - started < HELPER_RESTART_WINDOW_MS);
    starts.splice(0, starts.length, ...recent);
    if (starts.length >= HELPER_MAX_RESTARTS) {
      throw unavailable('The iOS helper keeps failing; it restarted three times in five minutes. Try again later.');
    }
    starts.push(now());
    const binary = yield* Effect.tryPromise({
      try: () => options.binary(rebuild),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    if (disposed) return yield* Effect.fail(unavailable('The iOS helper is shut down.'));
    // Until the handshake succeeds the startup scope owns the child, including listener installation failures.
    const spawned = yield* Effect.acquireRelease(
      Effect.try({ try: () => options.spawn(binary), catch: (cause) => new Cause.UnknownError(cause) }),
      (child) =>
        Effect.promise(() => {
          if (running?.child === child) return Promise.resolve();
          return current === child ? stop(child) : stopping;
        }),
    );
    current = spawned;
    writes = Semaphore.makeUnsafe(1);
    spawned.onLine((line) => {
      let reply: Reply;
      try {
        const parsed: unknown = JSON.parse(line);
        if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
          warn('Expected an object from the iOS helper.');
          return;
        }
        reply = parsed as Reply;
      } catch {
        // The line and JSON parser diagnostics can contain private app data.
        warn('Received malformed JSON from the iOS helper.');
        return;
      }
      const id = typeof reply.id === 'number' ? reply.id : undefined;
      if (id === undefined || pending.get(id)?.target !== spawned) return;
      const entry = take(id);
      if (entry)
        Deferred.doneUnsafe(
          entry.reply,
          reply.ok === true ? Effect.succeed(reply.result) : Effect.fail(replyError(reply.error)),
        );
    });
    spawned.onExit((code) => {
      if (current === spawned) {
        current = undefined;
        running = undefined;
      }
      failAll(unavailable(`The iOS helper exited (code ${String(code)}); it restarts on the next call.`), spawned);
    });
    const result = yield* Effect.tryPromise({
      try: () => send(spawned, 'probe', undefined, {}),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    if (
      result === null ||
      typeof result !== 'object' ||
      !('protocolVersion' in result) ||
      !Number.isInteger(result.protocolVersion) ||
      !('missing' in result) ||
      !Array.isArray(result.missing) ||
      !result.missing.every((capability: unknown) => typeof capability === 'string')
    ) {
      return yield* Effect.fail(unavailable('The iOS helper returned an invalid probe.'));
    }
    const probe = result as HelperProbe;
    if (probe.protocolVersion !== HELPER_PROTOCOL_VERSION) {
      if (!rebuild) return undefined;
      return yield* Effect.fail(
        unavailable(
          'The iOS helper speaks protocol ' +
            String(probe.protocolVersion) +
            ', not ' +
            String(HELPER_PROTOCOL_VERSION) +
            ', even after a rebuild.',
        ),
      );
    }
    if (disposed || current !== spawned) return yield* Effect.fail(unavailable('The iOS helper is not running.'));
    running = { child: spawned, probe };
    return running;
  });

  const startup = Effect.runSync(
    Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: () =>
        Effect.gen(function* () {
          starting = true;
          try {
            const first = yield* Effect.scoped(launch(false));
            if (first) return first;
            const rebuilt = yield* Effect.scoped(launch(true));
            if (!rebuilt) return yield* Effect.fail(unavailable('The iOS helper failed to rebuild.'));
            return rebuilt;
          } finally {
            starting = false;
          }
        }),
    }),
  );

  const ready = async () => {
    await stopping;
    if (disposed) throw unavailable('The iOS helper is shut down.');
    if (running !== undefined) return running;
    // Startup belongs to the host. A single caller abort must not interrupt the shared probe.
    return invokeIos(options.invocation, Cache.get(startup, 0));
  };

  return {
    async probe() {
      return (await ready()).probe;
    },
    async observe(udid, limits, signal) {
      const { child: target } = await ready();
      // UTF-8 bytes are never fewer than UTF-16 units, so a reply under this byte cap fits the line reader.
      const params = { ...limits, maxReplyBytes: HELPER_MAX_LINE_CHARS };
      return (await send(target, 'observe', udid, params, signal)) as HelperObservation;
    },
    async inputTarget(udid, signal) {
      const { child: target } = await ready();
      const result = (await send(target, 'inputTarget', udid, {}, signal)) as { bundleId?: unknown } | null;
      if (typeof result?.bundleId !== 'string' || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(result.bundleId)) {
        throw unavailable('The iOS helper cannot identify the foreground app for sensitive input.');
      }
      return { bundleId: result.bundleId };
    },
    async act(udid, action: HelperAction, signal) {
      const { child: target } = await ready();
      await send(target, 'act', udid, action, signal);
    },
    async forget(udid) {
      // A serial native reply is the release barrier, or observed process death makes it unnecessary.
      await stopping;
      if (starting) await ready();
      if (current !== undefined) await send(current, 'forget', udid, {});
    },
    async dispose() {
      disposed = true;
      try {
        if (current !== undefined) await stop(current, unavailable('The iOS helper is shut down.'));
        else await stopping;
      } finally {
        await Promise.allSettled(diagnostics);
      }
    },
  };
}
