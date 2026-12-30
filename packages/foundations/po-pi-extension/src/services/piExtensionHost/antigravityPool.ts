import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import type { ProviderSessionAdmission } from '@agimon-ai/po-core/piExtensionSupport';
import { Clock, Effect, Exit, Path, RcMap, Scope, Semaphore } from 'effect';

import { AntigravityPoolError, AntigravityPoolOperationError } from '../../dataTypes/antigravityPoolErrors';

/** Most live agy processes one host keeps; idle ones are evicted oldest first to admit another. */
export const AntigravityPoolCapacity = 32;
/** Longest a shared, unhealthy worker keeps serving its other borrowers before it is closed. */
export const PoolDrainCapMs = 10_000;

export interface AntigravityPoolOptions {
  readonly capacity?: number;
  readonly drainCapMs?: number;
}

export interface AntigravityProcessSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  authMethod?: string | undefined;
  home: string;
  context: ProviderSessionAdmission;
  idleTimeoutMs: number;
}

interface FolderProcess {
  readonly connection: Promise<unknown>;
  readonly draining: boolean;
  drain(): void;
  close(): Promise<void>;
  onLost(listener: () => void): () => void;
}

type Start = (spec: AntigravityProcessSpec) => FolderProcess;
interface Entry {
  readonly key: string;
  readonly spec: AntigravityProcessSpec;
  readonly start: Start;
  process?: FolderProcess;
  scope?: Scope.Scope;
  closing?: Promise<void>;
  /** Leases currently borrowing this process. */
  borrowers: number;
  /** Clock time of the last acquire or release, for idle-first LRU eviction. */
  lastUsed: number;
  /** Holds one admission permit while the process may be live. */
  admitted: boolean;
}

const launchIdentity = Effect.fnUntraced(function* (spec: AntigravityProcessSpec, path: Path.Path) {
  const { basename, dirname, isAbsolute, resolve } = path;
  const delimiter = path.sep === '\\' ? ';' : ':';
  const { files } = spec.context;
  // No local lookup for another namespace or a PATH that Node would fill from ambient defaults.
  if (spec.context.filesystemId !== 'node:local' || !isAbsolute(spec.cwd) || !isAbsolute(spec.home) || !spec.env.PATH)
    return undefined;
  const cwd = yield* Effect.tryPromise({
    try: () => files.canonicalPath(spec.cwd, BACKGROUND_CONTEXT),
    catch: (cause) => new AntigravityPoolOperationError({ message: 'Failed to resolve working directory', cause }),
  });
  if (!cwd.ok) return undefined;
  let profile = spec.home;
  const missing: string[] = [];
  for (;;) {
    const canonical = yield* Effect.tryPromise({
      try: () => files.canonicalPath(profile, BACKGROUND_CONTEXT),
      catch: (cause) => new AntigravityPoolOperationError({ message: 'Failed to resolve home directory', cause }),
    });
    if (canonical.ok) {
      profile = resolve(canonical.value, ...missing);
      break;
    }
    const parent = dirname(profile);
    if (canonical.error.code !== 'not_found' || parent === profile) return undefined;
    missing.unshift(basename(profile));
    profile = parent;
  }
  const commands = spec.env.PATH.split(delimiter).map((part) => resolve(spec.cwd, part, spec.command));
  for (const command of commands) {
    const canonical = yield* Effect.tryPromise({
      try: () => files.canonicalPath(command, BACKGROUND_CONTEXT),
      catch: (cause) => new AntigravityPoolOperationError({ message: 'Failed to resolve command path', cause }),
    });
    if (!canonical.ok) continue;
    const info = yield* Effect.tryPromise({
      try: () => files.fileInfo(canonical.value, BACKGROUND_CONTEXT),
      catch: (cause) => new AntigravityPoolOperationError({ message: 'Failed to inspect command path', cause }),
    });
    // Keep the selected launch path in the identity too: wrappers can use argv[0] for lookup.
    if (info.ok && info.value.kind === 'file') return { cwd: cwd.value, profile, command, executable: canonical.value };
  }
  return undefined;
});

// Host shutdown, the drain deadline and last release can race. Close only once.
function closeProcess(entry: Entry) {
  return Effect.promise(() => (entry.closing ??= entry.process!.close()));
}

export const makeAntigravityPoolWith = (options: AntigravityPoolOptions = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const capacity = Math.max(1, options.capacity ?? AntigravityPoolCapacity);
    const drainCapMs = Math.max(0, options.drainCapMs ?? PoolDrainCapMs);
    const admission = yield* Semaphore.make(capacity);
    const owner = yield* Scope.Scope;
    const scope = yield* Scope.fork(owner);
    const context = yield* Effect.context();
    const run = Effect.runPromiseWith(context);
    const hmac = yield* Effect.promise(() =>
      crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
    );
    const encoder = new TextEncoder();
    const current = new Map<string, Entry>();
    const live = new Set<Entry>();
    const borrowers = new Set<Scope.Closeable>();
    let closed = false;
    let map: RcMap.RcMap<Entry, FolderProcess, AntigravityPoolOperationError>;

    const releasePermit = (entry: Entry) =>
      Effect.suspend(() => {
        if (!entry.admitted) return Effect.void;
        entry.admitted = false;
        return admission.release(1);
      });

    // A borrower with no siblings stops its process now (SIGTERM, then SIGKILL after 1 s in the
    // connection close). Siblings keep a shared worker for at most drainCapMs; the caller closes its own ACP session.
    const invalidate = (entry: Entry, others = 0) =>
      Effect.gen(function* () {
        if (current.get(entry.key) !== entry) return;
        current.delete(entry.key);
        if (entry.process && entry.scope) {
          entry.process.drain();
          const close = others > 0 ? Effect.delay(closeProcess(entry), drainCapMs) : closeProcess(entry);
          yield* Effect.forkIn(close, entry.scope, { startImmediately: true });
        }
        yield* RcMap.invalidate(map, entry);
      });

    // Idle-first LRU: never use RcMap capacity, which refuses instead of evicting idle entries.
    const evictIdle = Effect.gen(function* () {
      const idle = [...live]
        .filter((entry) => entry.borrowers === 0 && entry.admitted)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (!idle) return false;
      if (current.get(idle.key) === idle) current.delete(idle.key);
      yield* RcMap.invalidate(map, idle);
      yield* releasePermit(idle);
      return true;
    });

    const admit = (entry: Entry) =>
      Effect.gen(function* () {
        if (entry.admitted) return;
        for (;;) {
          if (yield* admission.takeIfAvailable(1)) {
            entry.admitted = true;
            return;
          }
          if (!(yield* evictIdle))
            return yield* new AntigravityPoolError({
              reason: 'CapacityExhausted',
              message: `Antigravity host pool is at capacity (${capacity} busy processes)`,
            });
        }
      });

    map = yield* Scope.provide(
      RcMap.make({
        idleTimeToLive: ({ spec }: Entry) => Math.min(Math.max(0, spec.idleTimeoutMs), 60_000),
        lookup: (entry: Entry) =>
          Effect.gen(function* () {
            entry.scope = yield* Scope.Scope;
            const process = yield* Effect.acquireRelease(
              Effect.try({
                try: () => {
                  const process = entry.start(entry.spec);
                  entry.process = process;
                  live.add(entry);
                  return process;
                },
                catch: (cause) =>
                  new AntigravityPoolOperationError({ message: 'Failed to start Antigravity process', cause }),
              }),
              () =>
                Effect.gen(function* () {
                  if (current.get(entry.key) === entry) current.delete(entry.key);
                  yield* closeProcess(entry).pipe(
                    Effect.ensuring(Effect.sync(() => live.delete(entry))),
                    Effect.ensuring(releasePermit(entry)),
                  );
                }),
            );
            yield* Effect.tryPromise({
              try: () => process.connection,
              catch: (cause) =>
                new AntigravityPoolOperationError({ message: 'Failed to connect Antigravity process', cause }),
            });
            yield* Effect.acquireRelease(
              Effect.try({
                try: () => process.onLost(() => void run(invalidate(entry))),
                catch: (cause) =>
                  new AntigravityPoolOperationError({ message: 'Failed to watch Antigravity process', cause }),
              }),
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            return process;
          }).pipe(Effect.onError(() => invalidate(entry).pipe(Effect.ensuring(releasePermit(entry))))),
      }),
      scope,
    );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        closed = true;
        // Close children before releasing borrowers: a pending connection may need close to settle.
        yield* Effect.forEach([...live], closeProcess, { concurrency: 'unbounded', discard: true }).pipe(
          Effect.ensuring(
            Effect.forEach([...borrowers], (borrower) => Scope.close(borrower, Exit.void), { discard: true }),
          ),
          Effect.ensuring(Scope.close(scope, Exit.void)),
          Effect.ensuring(Effect.sync(() => current.clear())),
        );
      }),
    );

    const acquire = Effect.fnUntraced(function* (spec: AntigravityProcessSpec, start: Start) {
      if (closed) return yield* new AntigravityPoolOperationError({ message: 'Antigravity host pool is closed' });
      const identity = yield* launchIdentity(spec, path);
      if (!identity) return undefined;
      // Undefined entries are omitted by Node spawn; sort to compare the exact environment, never log its digest.
      const environment = Object.entries(spec.env)
        .filter(([, value]) => value !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const digest = yield* Effect.tryPromise({
        try: () => crypto.subtle.sign('HMAC', hmac, encoder.encode(JSON.stringify(environment))),
        catch: (cause) => new AntigravityPoolOperationError({ message: 'Failed to hash environment', cause }),
      });
      const key = JSON.stringify([
        spec.context.workspaceId,
        spec.context.filesystemId,
        identity.cwd,
        identity.command,
        identity.executable,
        identity.profile,
        spec.args,
        spec.authMethod,
        spec.context.homeDirectory,
        Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''),
      ]);
      if (closed) return yield* new AntigravityPoolOperationError({ message: 'Antigravity host pool is closed' });
      const borrower = Scope.makeUnsafe();
      borrowers.add(borrower);
      const release = Scope.close(borrower, Exit.void).pipe(
        Effect.ensuring(Effect.sync(() => borrowers.delete(borrower))),
      );
      const now = yield* Clock.currentTimeMillis;
      let entry = current.get(key);
      if (!entry) {
        entry = {
          key,
          spec: { ...spec, command: identity.command, cwd: identity.cwd },
          start,
          borrowers: 0,
          lastUsed: now,
          admitted: false,
        };
        current.set(key, entry);
      }
      const target = entry;
      yield* admit(target).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (current.get(key) === target && !live.has(target)) current.delete(key);
          }),
        ),
        Effect.onError(() => release),
      );
      const process = yield* Scope.provide(RcMap.get(map, target), borrower).pipe(Effect.onError(() => release));
      if (closed || process.draining) {
        yield* release;
        return yield* new AntigravityPoolOperationError({ message: 'Antigravity process retired during acquisition' });
      }
      target.borrowers++;
      target.lastUsed = now;
      let active = true;
      const leave = Effect.gen(function* () {
        if (!active) return;
        active = false;
        target.borrowers--;
        target.lastUsed = yield* Clock.currentTimeMillis;
      });
      return {
        process,
        release: () => run(leave.pipe(Effect.andThen(release))),
        invalidate: () => run(invalidate(target, target.borrowers - (active ? 1 : 0))),
      };
    });
    return { acquire: (spec: AntigravityProcessSpec, start: Start) => run(acquire(spec, start)) };
  });

export const makeAntigravityPool = makeAntigravityPoolWith();

export type AntigravityPool = Effect.Success<typeof makeAntigravityPool>;
