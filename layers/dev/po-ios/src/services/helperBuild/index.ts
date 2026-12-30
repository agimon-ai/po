import { Cause, Cache, Effect, Semaphore } from 'effect';
import { Digest } from 'effect/crypto';

import { HELPER_BUILD_LOCK, HELPER_BUILD_TIMEOUT_MS, HELPER_PRODUCT, HELPER_SOURCES } from '../../constants/ios';
import { IosError } from '../../dataTypes/iosErrors';
import { invokeIos } from '../iosInvocation';
import type { HelperBuild, HelperBuildOptions } from './type';

const tail = (text: string) => text.trim().split('\n').slice(-5).join('\n');

/**
 * Builds the Swift helper from the package's sources with the person's own Xcode, once per toolchain and source
 * hash, under a `po/db` lock so two servers never build into one folder.
 */
export function createHelperBuild(options: HelperBuildOptions): HelperBuild {
  const { run, files, store } = options;
  const now = options.now ?? Date.now;
  const lockPollMs = options.lockPollMs ?? 1000;
  let cached: string | undefined;
  let generation = { rebuild: false };
  const builds = Semaphore.makeUnsafe(1);

  const sourceBytes = async () => {
    const toolchain = await run(['xcrun', 'swift', '--version']).catch(() => undefined);
    if (toolchain === undefined || toolchain.exitCode !== 0) {
      throw new IosError({
        code: 'IOS_NO_XCODE',
        reason: 'xcrun swift is not available. Install Xcode and run xcode-select.',
      });
    }
    let text = toolchain.stdout.trim();
    for (const source of HELPER_SOURCES) {
      text += `\0${source}\0${await files.readText(`${options.sourceDirectory}/${source}`)}`;
    }
    return new TextEncoder().encode(text);
  };

  const lock = Effect.gen(function* () {
    const deadline = now() + HELPER_BUILD_TIMEOUT_MS;
    while (
      !(yield* Effect.tryPromise({
        try: () => store.acquireLock(HELPER_BUILD_LOCK, options.owner, now() + HELPER_BUILD_TIMEOUT_MS, now()),
        catch: (cause) => new Cause.UnknownError(cause),
      }))
    ) {
      if (now() > deadline)
        throw new IosError({
          code: 'IOS_HELPER_UNAVAILABLE',
          reason: 'Another Po server is still building the iOS helper.',
        });
      yield* Effect.interruptible(Effect.sleep(lockPollMs));
    }
  });

  const build = Effect.fnUntraced(function* (directory: string, rebuild: boolean) {
    const binary = `${directory}/${HELPER_PRODUCT}`;
    if (
      !rebuild &&
      (yield* Effect.tryPromise({ try: () => files.exists(binary), catch: (cause) => new Cause.UnknownError(cause) }))
    )
      return binary;
    yield* Effect.acquireRelease(lock, () => Effect.promise(() => store.releaseLock(HELPER_BUILD_LOCK, options.owner)));
    // Another server may have finished the same build while this one waited for the lock.
    if (
      !rebuild &&
      (yield* Effect.tryPromise({ try: () => files.exists(binary), catch: (cause) => new Cause.UnknownError(cause) }))
    )
      return binary;
    options.onProgress?.('Building the iOS helper with Xcode; this takes a minute the first time.');
    yield* Effect.tryPromise({
      try: () => files.createDir(directory),
      catch: (cause) => new Cause.UnknownError(cause),
    });
    const swiftBuild = [
      'xcrun',
      'swift',
      'build',
      '-c',
      'release',
      '--package-path',
      options.sourceDirectory,
      '--scratch-path',
      `${directory}/.build`,
      '--product',
      HELPER_PRODUCT,
    ];
    const built = yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => run(swiftBuild, { timeoutMs: HELPER_BUILD_TIMEOUT_MS }),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    );
    if (built.exitCode !== 0) {
      throw new IosError({
        code: 'IOS_HELPER_UNAVAILABLE',
        reason: `The iOS helper failed to build:\n${tail(built.stderr || built.stdout)}`,
      });
    }
    const binPath = (yield* Effect.tryPromise({
      try: () => run([...swiftBuild, '--show-bin-path']),
      catch: (cause) => new Cause.UnknownError(cause),
    })).stdout.trim();
    const copied = yield* Effect.uninterruptible(
      Effect.tryPromise({
        try: () => run(['cp', `${binPath}/${HELPER_PRODUCT}`, binary]),
        catch: (cause) => new Cause.UnknownError(cause),
      }),
    );
    if (copied.exitCode !== 0)
      throw new IosError({
        code: 'IOS_HELPER_UNAVAILABLE',
        reason: `Could not copy the iOS helper: ${tail(copied.stderr)}`,
      });
    return binary;
  });
  const cache = Effect.runSync(
    Cache.make({
      capacity: 1,
      timeToLive: 0,
      lookup: (request: typeof generation) =>
        Effect.gen(function* () {
          const configured = options.configuredPath;
          if (configured !== undefined) {
            if (yield* Effect.promise(() => files.exists(configured))) return configured;
            throw new IosError({
              code: 'IOS_HELPER_UNAVAILABLE',
              reason: `ios.helperPath ${configured} does not exist.`,
            });
          }
          const bytes = yield* Effect.promise(sourceBytes);
          const hash = yield* options.digest.digestHex(Digest.sha256, bytes);
          const directory = `${options.cacheRoot}/${hash.slice(0, 16)}`;
          return yield* builds.withPermits(1)(
            Effect.suspend(() =>
              request === generation ? Effect.scoped(build(directory, request.rebuild)) : Effect.undefined,
            ),
          );
        }),
    }),
  );

  return {
    async binary(rebuild = false) {
      if (rebuild && !generation.rebuild) {
        generation = { rebuild: true };
        cached = undefined;
      }
      while (cached === undefined) {
        const request = generation;

        try {
          const path = await invokeIos(options.invocation, Cache.get(cache, request));
          if (generation === request) cached = path;
        } finally {
          if (generation === request && request.rebuild) generation = { rebuild: false };
        }
      }
      return cached;
    },
  };
}
