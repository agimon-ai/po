// @scaffold-generated
import {
  BoundBrowserError,
  createBoundBrowserBacking,
  type BoundBrowserBacking,
  type BoundBrowserBackingOptions,
  type BoundBrowserRuntime,
  type BoundBrowserRuntimeOptions,
} from '@agimon-ai/po-browse-tool';
import { Cache, Cause, Effect, Equal, Exit, Scope, type Path } from 'effect';

import { MANAGED_BROWSER_NAME } from '../../constants/browse';
import { BrowserProviderFailure } from '../../dataTypes/browseErrors';
import type { BrowseManager, BrowseManagerEntry, BrowseManagerOptions } from './type';

const MAX_PENDING = 64;
const CLOSE_RETRY_MS = 60_000;
const MAX_ENV_HEX_BYTES = 96;

/** Canonical, collision-free, case-insensitive-FS-safe segment matching browse-tool's encoding. */
function environmentPartitionSegment(environmentId: string): string {
  if (typeof environmentId !== 'string' || !environmentId.trim()) {
    throw new Error('Environment ID must be a non-empty string');
  }
  const bytes = new TextEncoder().encode(environmentId);
  if (bytes.length > MAX_ENV_HEX_BYTES) {
    throw new Error('Environment ID exceeds maximum partition segment length');
  }
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return `env-${hex}`;
}

function partitionProfilesDirectory(paths: Path.Path, profilesDirectory: string, environmentId: string): string {
  return paths.join(profilesDirectory, 'environments', environmentPartitionSegment(environmentId));
}

interface Entry {
  readonly options: BoundBrowserBackingOptions;
  readonly partitionedDirectory: string;
  readonly backing: Promise<BoundBrowserBacking>;
  opened?: BoundBrowserBacking;
  waiters: number;
  readonly sessions: Map<symbol, Set<BoundBrowserRuntime>>;
  readonly departures: Set<Promise<void>>;
  state: BrowseManagerEntry['state'];
  closing?: Promise<void>;
}

/** A failure outside browse-tool's own reasons; `reason` is safe to log and forward. */
function refusal(reason: string, message: string) {
  return Object.assign(new Error(message), { reason });
}

// Wait for every provider even on failure, then surface the first close error.
function drain(tasks: Iterable<Effect.Effect<unknown, Cause.UnknownError | BrowserProviderFailure>>) {
  return Effect.all(Array.from(tasks), { concurrency: 'unbounded', mode: 'result' }).pipe(
    Effect.flatMap((results) => {
      for (const result of results) if (result._tag === 'Failure') return Effect.fail(result.failure);
      return Effect.void;
    }),
  );
}

function closeFailure(error: unknown): never {
  if ((error instanceof BrowserProviderFailure || Cause.isUnknownError(error)) && error.cause instanceof Error)
    throw error.cause;
  throw new BoundBrowserError({ reason: 'browser_close_failed', message: 'Bound browser shutdown failed' });
}

/** One backing per canonical profile directory and name, shared as session-owned views. */
export function createBrowseManager(
  paths: Path.Path,
  run: <A, E>(program: Effect.Effect<A, E>, options?: Effect.RunOptions) => Promise<A>,
  options: BrowseManagerOptions,
): BrowseManager {
  const createBacking = options.createBacking ?? createBoundBrowserBacking;
  const entries = new Map<string, Entry>();
  const sessions = new Map<string, symbol>();
  const departures = new Map<symbol, Set<Promise<void>>>();
  const draining = new Map<symbol, Promise<void>>();
  const retiring = new Map<string, Promise<void>>();
  const sessionToken = (id: string) => {
    const token = sessions.get(id) ?? Symbol();
    if (id && !shutdown.signal.aborted) sessions.set(id, token);
    return token;
  };
  const pending = new Map<symbol, Set<Promise<BoundBrowserRuntime>>>();
  const retries = Scope.makeUnsafe();
  const shutdown = new AbortController();
  let disposal: Promise<void> | undefined;

  function assertOpen(sessionId: string, token: symbol) {
    if (shutdown.signal.aborted)
      return Effect.fail(refusal('browser_manager_unavailable', 'The browser manager is shutting down'));
    if (sessions.get(sessionId) !== token)
      return Effect.fail(refusal('browser_session_closed', 'The browser session has ended'));
    return Effect.void;
  }

  /** Retain failed closes for retry and diagnostics, never forget a browser that may still be alive. */
  function closing(key: string, entry: Entry, work: Promise<void>): Promise<void> {
    entry.state = 'closing';
    const outcome = run(
      tryBrowseManager(() => work).pipe(
        Effect.matchEffect({
          onSuccess: () =>
            Effect.sync(() => {
              if (entries.get(key) === entry && entry.sessions.size === 0) entries.delete(key);
            }),
          onFailure: () => {
            entry.state = 'close_failed';
            if (shutdown.signal.aborted) return Effect.void;
            const retry = Effect.gen(function* () {
              yield* Effect.sleep(options.closeRetryMs ?? CLOSE_RETRY_MS);
              if (shutdown.signal.aborted || entries.get(key) !== entry || entry.state !== 'close_failed') return;
              yield* Effect.promise(() => closing(key, entry, entry.opened!.close()));
            });
            return Effect.asVoid(Effect.forkIn(retry, retries, { startImmediately: true }));
          },
        }),
      ),
    );
    entry.closing = outcome;
    void outcome.then(() => {
      if (entry.closing === outcome) entry.closing = undefined;
    });
    return outcome;
  }

  function open(key: string, backingOptions: BoundBrowserBackingOptions, partitionedDirectory: string): Entry {
    const entry: Entry = {
      options: backingOptions,
      partitionedDirectory,
      backing: createBacking(backingOptions),
      sessions: new Map(),
      waiters: 0,
      departures: new Set(),
      state: 'open',
    };
    entries.set(key, entry);
    void entry.backing.then(
      (backing) => {
        entry.opened = backing;
      },
      () => {
        if (entries.get(key) === entry) entries.delete(key);
      },
    );
    return entry;
  }

  // Share concurrent probes only. A later activation must see filesystem changes.
  const probeCache = run(
    Cache.make({
      capacity: 256,
      timeToLive: 0,
      lookup: (directory: string) => tryBrowseManager(() => options.canonicalDirectory(directory)),
    }),
  );
  const create = Effect.fnUntraced(function* (
    sessionId: string,
    token: symbol,
    runtimeOptions: BoundBrowserRuntimeOptions,
  ) {
    if (typeof sessionId !== 'string' || !sessionId)
      return yield* Effect.fail(refusal('browser_session_invalid', 'Bound browser requires a session'));
    yield* assertOpen(sessionId, token);
    if (typeof runtimeOptions.profilesDirectory !== 'string' || !runtimeOptions.profilesDirectory.trim())
      return yield* Effect.fail(
        new BoundBrowserError({
          reason: 'browser_profile_invalid',
          message: 'Bound browser requires explicit profile storage',
        }),
      );
    const { profileName } = runtimeOptions;
    if (MANAGED_BROWSER_NAME.test(profileName))
      return yield* Effect.fail(
        new BoundBrowserError({
          reason: 'browser_profile_invalid',
          message: 'Bound browser cannot use a managed profile',
        }),
      );
    const probes = yield* Effect.promise(() => probeCache);
    const hubDirectory = options.hubProfilesDirectory();
    const directory = Cache.get(probes, runtimeOptions.profilesDirectory);
    // Requests for the hub itself need only one canonical probe, even on failure.
    const directories = yield* Effect.result(
      runtimeOptions.profilesDirectory === hubDirectory
        ? Effect.map(directory, (path) => [path, path] as [string, string])
        : Effect.all([directory, Cache.get(probes, hubDirectory)], { concurrency: 'unbounded' }),
    );
    yield* assertOpen(sessionId, token);
    if (directories._tag === 'Failure')
      return yield* Effect.fail(
        new BoundBrowserError({ reason: 'browser_profile_invalid', message: 'Bound browser storage is unavailable' }),
      );
    const [profilesDirectory, hub] = directories.success;
    const child = paths.relative(hub, profilesDirectory);
    if (!paths.isAbsolute(child) && child !== '..' && !child.startsWith('..' + paths.sep))
      return yield* Effect.fail(
        new BoundBrowserError({
          reason: 'browser_profile_invalid',
          message: 'Bound browser cannot use the shared profile storage',
        }),
      );
    const environmentId = runtimeOptions.environmentId;
    if (environmentId !== undefined) {
      yield* Effect.try({
        try: () => environmentPartitionSegment(environmentId),
        catch: () =>
          new BoundBrowserError({ reason: 'browser_profile_invalid', message: 'Bound browser environment is invalid' }),
      });
    }
    const partitionedDirectory =
      environmentId !== undefined
        ? partitionProfilesDirectory(paths, profilesDirectory, environmentId)
        : profilesDirectory;
    const backingOptions = structuredClone({
      profileName,
      profilesDirectory,
      ...(environmentId === undefined ? {} : { environmentId }),
      proxy: runtimeOptions.proxy,
      identity: runtimeOptions.identity,
    });
    const key =
      environmentId !== undefined
        ? `${partitionedDirectory}\0${environmentId}\0${profileName}`
        : `${profilesDirectory}\0${profileName}`;
    for (;;) {
      yield* assertOpen(sessionId, token);
      const entry = entries.get(key) ?? open(key, backingOptions, partitionedDirectory);
      if (entry.waiters >= MAX_PENDING)
        return yield* Effect.fail(refusal('browser_queue_full', 'Too many pending requests for this browser'));
      entry.waiters++;
      const backing = yield* tryBrowseManager(() => entry.backing).pipe(
        Effect.tap(() => (entry.closing ? Effect.promise(() => entry.closing!) : Effect.void)),
        Effect.ensuring(
          Effect.sync(() => {
            entry.waiters--;
          }),
        ),
      );
      if (
        !shutdown.signal.aborted &&
        sessions.get(sessionId) !== token &&
        entry.sessions.size === 0 &&
        !entry.waiters &&
        entries.get(key) === entry &&
        entry.state === 'open'
      )
        yield* Effect.promise(() => closing(key, entry, backing.close()));
      yield* assertOpen(sessionId, token);
      if (entries.get(key) !== entry) continue;
      if (entry.state === 'close_failed')
        return yield* Effect.fail(
          new BoundBrowserError({
            reason: 'browser_close_failed',
            message: 'The previous bound browser could not be closed',
          }),
        );
      if (!Equal.equals(entry.options, backingOptions)) {
        if (!entry.waiters && entry.sessions.size === 0)
          yield* Effect.promise(() => closing(key, entry, backing.close()));
        return yield* Effect.fail(
          refusal('browser_identity_mismatch', 'Bound browser is running under another proxy or identity'),
        );
      }
      const held = entry.sessions.get(token) ?? new Set<BoundBrowserRuntime>();
      let view: BoundBrowserRuntime;
      const created = yield* Effect.result(
        Effect.try({
          try: () =>
            backing.view({
              allowedOrigins: runtimeOptions.allowedOrigins,
              resolveSecret: runtimeOptions.resolveSecret,
              readEnv: runtimeOptions.readEnv,
              onDispose(outcome) {
                entry.departures.add(outcome);
                const leaving = departures.get(token) ?? new Set<Promise<void>>();
                departures.set(token, leaving);
                leaving.add(outcome);
                held.delete(view);
                if (held.size === 0 && entry.sessions.get(token) === held) entry.sessions.delete(token);
                if (entry.sessions.size === 0)
                  void closing(
                    key,
                    entry,
                    run(drain(Array.from(entry.departures, (pending) => tryBrowseManager(() => pending)))),
                  );
                const settled = () => {
                  entry.departures.delete(outcome);
                  leaving.delete(outcome);
                  if (!leaving.size) departures.delete(token);
                };
                void outcome.then(settled, settled);
              },
            }),
          catch: (cause) => new Cause.UnknownError(cause),
        }),
      );
      if (created._tag === 'Failure') {
        if (entry.sessions.size === 0) yield* Effect.promise(() => closing(key, entry, backing.close()));
        return yield* Effect.fail(
          new BoundBrowserError({ reason: 'browser_profile_invalid', message: 'Bound browser view is invalid' }),
        );
      }
      view = created.success;
      held.add(view);
      entry.sessions.set(token, held);
      return view;
    }
  });

  return {
    mountSession: sessionToken,
    createBoundBrowser(sessionId, runtimeOptions, generation) {
      if (shutdown.signal.aborted)
        return Promise.reject(refusal('browser_manager_unavailable', 'The browser manager is shutting down'));
      if (!generation && (options.requireGeneration || retiring.has(sessionId)))
        return Promise.reject(refusal('browser_session_closed', 'A current browser session generation is required'));
      const token = generation ?? sessionToken(sessionId);
      if ((pending.get(token)?.size ?? 0) >= MAX_PENDING)
        return Promise.reject(refusal('browser_queue_full', 'Too many pending browser requests for this session'));
      const work = run(create(sessionId, token, runtimeOptions), { signal: shutdown.signal }).catch(
        (error: unknown) => {
          if (shutdown.signal.aborted)
            throw refusal('browser_manager_unavailable', 'The browser manager is shutting down');
          throw error instanceof BrowserProviderFailure || Cause.isUnknownError(error) ? error.cause : error;
        },
      );
      const held = pending.get(token) ?? new Set<Promise<BoundBrowserRuntime>>();
      pending.set(token, held);
      held.add(work);
      const settled = () => {
        held.delete(work);
        if (held.size === 0) pending.delete(token);
      };
      void work.then(settled, settled);
      return work;
    },
    releaseSession(sessionId, generation) {
      if (!generation && options.requireGeneration)
        return Promise.reject(refusal('browser_session_closed', 'A current browser session generation is required'));
      const token = generation ?? sessions.get(sessionId);
      if (!token) return retiring.get(sessionId) ?? Promise.resolve();
      const existing = draining.get(token);
      if (existing) return existing;
      if (sessions.get(sessionId) !== token) return Promise.resolve();
      sessions.delete(sessionId);
      // Fence synchronously and capture departures before pending creates can settle.
      const leaving = [...(departures.get(token) ?? [])];
      const creating = pending.get(token);
      const views = [...entries.values()].flatMap((entry) => [...(entry.sessions.get(token) ?? [])]);
      const work = run(
        drain([
          ...leaving.map((outcome) => tryBrowseManager(() => outcome)),
          ...views.map((view) => tryBrowseManager(() => view.dispose())),
          ...Array.from(creating ?? [], (pending) => Effect.ignore(tryBrowseManager(() => pending))),
        ]),
      )
        .catch(closeFailure)
        .finally(() => {
          draining.delete(token);
          if (retiring.get(sessionId) === work) retiring.delete(sessionId);
        });
      retiring.set(sessionId, work);
      draining.set(token, work);
      return work;
    },
    snapshot() {
      return Array.from(entries.values(), (entry) => ({
        profileName: entry.options.profileName,
        profilesDirectory: entry.partitionedDirectory,
        ...(entry.options.environmentId === undefined ? {} : { environmentId: entry.options.environmentId }),
        sessions: entry.sessions.size,
        tabs: entry.opened?.tabs ?? 0,
        state: entry.state,
      }));
    },
    dispose() {
      shutdown.abort();
      sessions.clear();
      disposal ??= run(
        Effect.gen(function* () {
          yield* Scope.close(retries, Exit.void);
          yield* drain(
            Array.from(entries, ([key, entry]) =>
              Effect.gen(function* () {
                const backing = yield* Effect.result(tryBrowseManager(() => entry.backing));
                if (backing._tag === 'Failure') return;
                const views = Array.from(entry.sessions.values()).flatMap((held) => [...held]);
                yield* Effect.ignore(drain(views.map((view) => tryBrowseManager(() => view.dispose()))));
                if (entry.closing) yield* Effect.promise(() => entry.closing!);
                // Retry even when the final view failed. A successful close is a no-op on the backing.
                yield* tryBrowseManager(() => backing.success.close());
                entries.delete(key);
              }),
            ),
          );
        }),
      )
        .catch(closeFailure)
        .finally(() => {
          disposal = undefined;
        });
      return disposal;
    },
  };
}

function tryBrowseManager<A>(work: (signal: AbortSignal) => PromiseLike<A>) {
  return Effect.tryPromise({ try: work, catch: (cause) => new BrowserProviderFailure({ cause }) });
}
