import { ARTIFACTS_CONTRACT, type ArtifactStorage } from '@agimon-ai/po-artifact';
import { openArtifactDownload } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT } from '@agimon-ai/po-core/locale';
import { PO_SESSION_FILES_CONTRACT } from '@agimon-ai/po-core/platform';
import { defineRoot, PoInvocation, runCleanups } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, PO_SERVER_HOST_CONTRACT, PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { isReloading } from '@agimon-ai/po-core/sessionProtocol';
import { type ScopedPoDbNamespace, usePoDb } from '@agimon-ai/po-db';
import { resolveRootSessionId } from '@agimon-ai/po-session/childProcess';
import { Cache, Cause, Effect, Exit, Path } from 'effect';
import { Digest } from 'effect/crypto';

import { IOS_PACKAGE } from '../../../../constants/ios';
import { DevicePoolFailure, IosAcquisitionFailed } from '../../../../dataTypes/iosErrors';
import { IOS_POOL_CONTRACT, IOS_PROFILE_RUNTIME_CONTRACT } from '../../../../schemas/contracts';
import type { IosLease, IosPool } from '../../../../services/devicePool/type';
import { createIosActivity } from '../../../../services/iosActivity';
import type { IosActivityRuntime } from '../../../../services/iosActivity/type';
import { createIosBuildRegistry, createIosBuilds, removeIosBuildsSession } from '../../../../services/iosBuilds';
import type { IosBuilds } from '../../../../services/iosBuilds/type';
import { createIosFiles } from '../../../../services/iosFiles';
import { createIosNamespace } from '../../../../services/iosNamespace';
import { iosActivityReaderEvent } from '../../../../types/iosUi';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

interface BuildProviders {
  readonly storage: Pick<ArtifactStorage, 'rootForSession' | 'fs'>;
  readonly database: ScopedPoDbNamespace;
  builds?: IosBuilds;
}

/** The session root value the ios methods read. */
interface IosSessionRoot {
  readonly polls: Set<Promise<unknown>>;
  readonly ui: IosActivityRuntime;
  readonly getBuilds: () => Promise<IosBuilds | undefined>;
}

/** Leases belong to the root session; build artifacts remain owned by their host session. */
export default defineRoot(
  Effect.gen(function* () {
    const host = yield* PO_SERVER_HOST_CONTRACT;
    const agent = yield* PoHeadlessHost;
    const scope = yield* PO_SERVER_SCOPE_CONTRACT;
    const invocation = yield* PoInvocation;
    const path = yield* Path.Path;
    const digest = yield* Digest.Digest;
    const retirement = new AbortController();
    // Stop pending lookups when admission closes, before the host drains invocation leases.
    const preparationSignal = invocation.background
      ? AbortSignal.any([retirement.signal, invocation.background.signal])
      : retirement.signal;
    const polls = new Set<Promise<unknown>>();
    const acquisitions = new Set<Promise<IosLease>>();
    const context = host.context;
    const { sessionId, environment, directEvents } = context;
    const shareRegisteredFile = context.shareRegisteredFile?.bind(context);
    let cleanupPool: IosPool | undefined;
    if (!sessionId) throw new Error('The iOS session UI requires a session identity.');
    const owner = resolveRootSessionId(sessionId, environment ?? {});
    let disposed = false;
    let artifacts: BuildProviders['storage'] | undefined;
    let db: ScopedPoDbNamespace | undefined;
    let providers: BuildProviders | undefined;
    // Every provider below may bind, rebind or withdraw while the session runs: follow each one.
    const follows = [
      scope.follow(ARTIFACTS_CONTRACT, (storage) => {
        artifacts = storage;
        return () => {
          if (artifacts === storage) {
            artifacts = undefined;
            providers = undefined;
          }
        };
      }),
      // Purges a removed session's build slot, and reports an unavailable po/db.
      usePoDb(scope, {
        onSessionRemoved: removeIosBuildsSession,
        onBind: (live) => {
          db = live;
          return () => {
            if (db === live) {
              db = undefined;
              providers = undefined;
            }
          };
        },
        onUnavailable: (message) => context.onNotice?.(`iOS builds are unavailable: ${message}`),
      }),
    ];
    // Keep the latest provider for teardown only: normal calls must observe withdrawal.
    follows.push(
      scope.follow(IOS_POOL_CONTRACT, (next) => {
        cleanupPool = next;
        return () => {
          // Only release the teardown reference once session disposal has started; mid-session
          // withdrawal still relies on the latest seen pool if no replacement binds before dispose.
          if (disposed && cleanupPool === next) cleanupPool = undefined;
        };
      }),
    );
    const pool = () => scope.resolve(IOS_POOL_CONTRACT);
    const fs = () => {
      const live = scope.resolve(PO_FS_CONTRACT);
      if (live === undefined) throw new Error('The po/fs service is not bound.');
      return createIosFiles(live);
    };
    const preparing = yield* Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: (pair: BuildProviders) =>
        Effect.gen(function* () {
          const artifactDirectory = yield* Effect.tryPromise({
            try: () => pair.storage.rootForSession(sessionId, environment ?? {}),
            catch: (cause) => new Cause.UnknownError(cause),
          });
          if (!artifactDirectory || disposed || providers !== pair) return undefined;
          const registry = createIosBuildRegistry(pair.database, sessionId);
          pair.builds = createIosBuilds({
            invocation,
            sessionId,
            artifactDirectory,
            registry,
            openArtifact: (relativePath) =>
              openArtifactDownload(
                path,
                artifactDirectory,
                relativePath,
                pair.storage.fs ?? scope.resolve(PO_FS_CONTRACT),
              ),
            ...(shareRegisteredFile ? { shareRegisteredFile } : {}),
          });
          return pair.builds;
        }),
    });
    const getBuilds = async (): Promise<IosBuilds | undefined> => {
      if (disposed || !artifacts || !db) return undefined;
      if (providers?.storage !== artifacts || providers.database !== db)
        providers = { storage: artifacts, database: db };
      const pair = providers;
      if (pair.builds) return pair.builds;
      const exit = await invocation.runExit(Cache.get(preparing, pair), { signal: preparationSignal });
      if (disposed || providers !== pair || Exit.hasInterrupts(exit)) return undefined;
      if (Exit.isFailure(exit)) {
        const failure = Cause.squash(exit.cause);
        // Generation retirement aborts before the root finalizer runs; fence preparation cleanly.
        if (isReloading(failure)) return undefined;
        throw failure instanceof DevicePoolFailure || Cause.isUnknownError(failure) ? failure.cause : failure;
      }
      return exit.value;
    };

    const ui = createIosActivity({
      invocation,
      owner,
      pool,
      latestBuild: async () => (await getBuilds())?.latest(),
      path,
      digest,
      async files() {
        const temporaryDirectory = scope.resolve(PO_SESSION_FILES_CONTRACT)?.temporaryDirectory;
        if (!temporaryDirectory) return undefined;
        const files = fs();
        const directory = path.join(temporaryDirectory, 'ios-frames');
        await files.createDir(directory);
        return {
          directory,
          async read(filePath, maxBytes) {
            const info = await files.fileInfo(filePath);
            if (info.size > maxBytes) throw new Error('Simulator frame is too large.');
            const bytes = await files.readBinary(filePath);
            if (bytes.length > maxBytes) throw new Error('Simulator frame changed while reading.');
            return bytes;
          },
          remove: (filePath) => files.remove(filePath),
        };
      },
    });
    directEvents?.publish(iosActivityReaderEvent, sessionId, ui);
    const namespace = createIosNamespace({
      invocation,
      t: (key, fallback) =>
        scope.resolve(PO_LANG_CONTRACT)?.t(scope.resolve(PO_PERSON_LOCALE_CONTRACT)?.read(), key, fallback) ?? fallback,
      sessionId,
      owner,
      pool,
      async acquireLease(callerSignal, acquire) {
        const signal = AbortSignal.any([callerSignal, retirement.signal]);
        let pending: Promise<IosLease> | undefined;
        // Pool cancellation may still need to settle a native boot or roll back a new lease.
        const acquisition = Effect.tryPromise({
          try: () => {
            signal.throwIfAborted();
            const work = Promise.resolve().then(() => {
              signal.throwIfAborted();
              return acquire(signal);
            });
            acquisitions.add(work);
            pending = work.finally(() => acquisitions.delete(work));
            return pending;
          },
          catch: (cause) => new IosAcquisitionFailed({ cause }),
        });
        await invocation.runExit(
          acquisition.pipe(
            Effect.onExit((exit) =>
              Effect.annotateCurrentSpan(
                'outcome',
                Exit.isSuccess(exit) ? 'acquired' : signal.aborted || Exit.hasInterrupts(exit) ? 'cancelled' : 'failed',
              ),
            ),
            Effect.withSpan('po_ios.acquire_lease', {}, { captureStackTrace: false }),
            // A failed tracer must neither block admission nor retry an admitted native command.
            Effect.catchDefect(() => (pending === undefined ? acquisition : Effect.void)),
          ),
          { signal: callerSignal },
        );
        if (pending !== undefined) return pending;
        signal.throwIfAborted();
        throw new Error('The iOS session is no longer available.');
      },
      builds: getBuilds,
      profile: () => scope.resolve(IOS_PROFILE_RUNTIME_CONTRACT),
      files: {
        exists: (filePath) => fs().exists(filePath),
        readBinary: (filePath) => fs().readBinary(filePath),
        writeText: (filePath, text) => fs().writeText(filePath, text),
        size: async (filePath) => (await fs().fileInfo(filePath)).size,
        async directory(name) {
          const root = await artifacts?.rootForSession(sessionId, environment ?? {});
          if (root === undefined) return undefined;
          const directory = path.join(root, `ios-${name}`);
          await fs().createDir(directory);
          return directory;
        },
      },
    });
    // Codemode may bind after this package mounts; follow re-registers whenever it appears or changes.
    follows.push(
      scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
        const binding = new AbortController();
        const registration = codemode.register(IOS_PACKAGE, {
          ...namespace,
          bind(run) {
            agent.assertActive(IOS_PACKAGE);
            binding.signal.throwIfAborted();
            return namespace.bind({ ...run, signal: AbortSignal.any([run.signal, binding.signal, retirement.signal]) });
          },
        });
        return () => {
          binding.abort(new Error('The iOS session is no longer available.'));
          registration.dispose();
        };
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        disposed = true;
        retirement.abort(new Error('The iOS session is no longer available.'));
        const teardownPool = cleanupPool;
        // Start withdrawal synchronously; a failed callback must not strand an owned device lease.
        const failures: unknown[] = [];
        for (const stop of follows.splice(0).reverse()) {
          try {
            stop();
          } catch (error) {
            failures.push(error);
          }
        }
        await runCleanups(
          [
            // Retire the published reader locally. Session host authority has already ended.
            () => ui.dispose(),
            async () => {
              // Drain pool settlement before the root's final lease sweep, even on child unmount.
              await Promise.allSettled([...acquisitions, ...polls]);
              if (owner === sessionId) await teardownPool?.releaseAll(owner);
            },
            () => {
              if (failures.length) throw new AggregateError(failures, 'iOS session registration withdrawal failed.');
            },
          ],
          'iOS session cleanup failed.',
        );
      }),
    );
    const root: IosSessionRoot = { polls, ui, getBuilds };
    return root;
  }),
  { exclusive: true, id: '@agimon-ai/po-ios/session', inject: [PoHeadlessHost] },
);
