import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Cause, type Context, Effect, Exit, Schedule } from 'effect';

import { VideoEditorError } from '../../dataTypes/VideoEditorError';
import type { StudioLauncher, StudioProcess } from '../studioHost/type';

const READY_TIMEOUT_MS = 45_000;
const POLL_MS = 250;
// safety-cap: bound background studio process log buffer in memory
const STUDIO_OUTPUT_SAFETY_CHARS = 256 * 1024;
/** Studio moves to the next port when ours was taken in the meantime, and says so in this line. */
const SERVER_LINE = /Server\s+http:\/\/([^:\s/]+):(\d+)/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost']);

export interface StudioHandle {
  dir: string;
  port: number;
  projectId: string;
  origin: string;
}

interface StudioEntry {
  readonly lifetime: AbortController;
  readonly ready: Promise<StudioHandle>;
  handle?: StudioHandle;
  output: string;
  exit?: string;
  child?: StudioProcess;
}

const unavailable = (message: string) => new VideoEditorError({ status: 503, message, code: 'studio_unavailable' });
const failure = (error: unknown) => (error instanceof VideoEditorError ? error : new Cause.UnknownError(error));
const original = (error: unknown) => (Cause.isUnknownError(error) ? error.cause : error);
const polling = Schedule.spaced(POLL_MS);

/** One session-owned launch and readiness promise per folder. Waiters never own the child. */
export function createStudioManager(invocation: Context.Service.Shape<typeof PoInvocation>, launcher: StudioLauncher) {
  const entries = new Map<string, StudioEntry>();
  const launches = new Set<Promise<StudioHandle>>();
  function release(entry: StudioEntry) {
    const child = entry.child;
    entry.child = undefined;
    child?.kill('SIGTERM');
  }
  function stop(dir: string): boolean {
    const entry = entries.get(dir);
    if (!entry) return false;
    entries.delete(dir);
    entry.lifetime.abort();
    // stop is synchronous, even if interruption arrives during acquisition.
    release(entry);
    return true;
  }

  const probe = Effect.fnUntraced(function* (entry: StudioEntry, dir: string, requested: number) {
    const match = SERVER_LINE.exec(entry.output);
    if (match && !LOOPBACK_HOSTS.has(match[1].toLowerCase())) {
      return yield* Effect.fail(unavailable(`Studio bound non-loopback host "${match[1]}".`));
    }
    const announced = Number(match?.[2]);
    const port = Number.isInteger(announced) && announced > 0 ? announced : requested;
    const origin = `http://127.0.0.1:${port}`;
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        launcher.fetch(origin + '/api/projects', {
          signal: AbortSignal.any([entry.lifetime.signal, signal, AbortSignal.timeout(2000)]),
        }),
      catch: failure,
    }).pipe(
      Effect.catchIf(
        (failure) => {
          const error = original(failure);
          return (
            error instanceof TypeError ||
            (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
          );
        },
        () => Effect.undefined,
      ),
    );
    if (!response?.ok) {
      if (response?.body) yield* Effect.promise(() => response.body!.cancel());
      return undefined;
    }
    const body = yield* Effect.tryPromise({
      try: () => response.json() as Promise<{ projects?: { id?: unknown; dir?: unknown }[] }>,
      catch: (error) =>
        unavailable(
          'Studio returned invalid JSON from /api/projects: ' +
            (error instanceof Error ? error.message : String(error)),
        ),
    });
    const project = body.projects?.find((item) => item.dir === dir);
    return typeof project?.id === 'string' ? { dir, port, projectId: project.id, origin } : undefined;
  });

  const launch = Effect.fnUntraced(function* (entry: StudioEntry, dir: string) {
    const port = yield* Effect.tryPromise({ try: () => launcher.freePort(), catch: failure });
    const child = yield* Effect.acquireRelease(
      Effect.try({
        try: () => {
          const spawned = launcher.spawn(dir, port);
          entry.child = spawned;
          return spawned;
        },
        catch: failure,
      }),
      (child) =>
        Effect.sync(() => {
          // On success the manager owns the child until stop or session disposal.
          if (!entry.handle && entry.child === child) release(entry);
        }),
    );

    child.onOutput((chunk) => {
      entry.output = (entry.output + chunk).slice(-STUDIO_OUTPUT_SAFETY_CHARS);
    });
    const exited = (message: string) => {
      entry.exit = message;
      if (entries.get(dir) === entry) stop(dir);
    };
    child.onError((error) => exited('Studio could not start: ' + error.message));
    child.onExit((code, signal) => {
      if (entry.child !== child) return;
      entry.child = undefined;
      exited(`Studio exited (${signal ?? code ?? 'unknown'}).`);
    });
    // A ready Studio needs no retry schedule or timeout fiber.
    const deadline = Date.now() + READY_TIMEOUT_MS;
    const initial = yield* probe(entry, dir, port);
    const handle =
      initial ??
      (yield* Effect.sleep(POLL_MS).pipe(
        Effect.andThen(
          probe(entry, dir, port).pipe(Effect.repeat({ schedule: polling, until: (result) => result !== undefined })),
        ),
        Effect.timeoutOrElse({
          duration: Math.max(0, deadline - Date.now()),
          orElse: () =>
            Effect.fail(
              unavailable(`Studio did not become ready within ${READY_TIMEOUT_MS / 1000}s. ${entry.output}`.trim()),
            ),
        }),
      ));
    if (!handle) return yield* Effect.fail(unavailable('Studio launch was stopped.'));
    entry.handle = handle;
    return handle;
  });

  async function start(entry: StudioEntry, dir: string) {
    const signal = entry.lifetime.signal;
    try {
      const exit = await invocation.runExit(Effect.scoped(launch(entry, dir)), { signal });
      if (Exit.isFailure(exit)) throw original(Cause.squash(exit.cause));
      signal.throwIfAborted();
      return exit.value;
    } catch (reason) {
      if (entries.get(dir) === entry) entries.delete(dir);
      release(entry);
      if (signal.aborted)
        throw unavailable(entry.exit ? (entry.exit + ' ' + entry.output).trim() : 'Studio launch was stopped.');
      throw reason instanceof Error ? reason : unavailable(String(reason));
    }
  }

  function ensure(dir: string): Promise<StudioHandle> {
    const existing = entries.get(dir);
    if (existing) return existing.ready;
    const entry: StudioEntry = {
      output: '',
      lifetime: new AbortController(),
      get ready() {
        return ready;
      },
    };
    entries.set(dir, entry);
    const ready = start(entry, dir).finally(() => {
      launches.delete(ready);
    });
    launches.add(ready);
    return ready;
  }
  return {
    ensure,
    stop,
    running: () => [...entries.values()].flatMap((entry) => entry.handle ?? []),
    dispose() {
      for (const dir of entries.keys()) stop(dir);
    },
    drain() {
      return Promise.allSettled(launches);
    },
  };
}
export type StudioManager = Omit<ReturnType<typeof createStudioManager>, 'drain'>;
