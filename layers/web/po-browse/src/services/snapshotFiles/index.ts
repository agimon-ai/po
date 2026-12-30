/**
 * Saves tab snapshots where Author can open them: the session's artifact
 * `screenshots/` folder when the host has one, else inside the session's working
 * directory, under a gitignored `.tmp/po-browse`. Folder names come from the
 * client, so every segment is sanitized, no folder on the path may be a
 * symlink, and the real path must stay inside the working directory.
 */
import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { BACKGROUND_CONTEXT, type FileError, type FileSystem, type Result } from '@agimon-ai/po-core/platform';

type Context = typeof BACKGROUND_CONTEXT;
import { Effect, type Path } from 'effect';

/** Newest snapshots kept per identity. */
export const SNAPSHOTS_KEPT = 20;

const ROOT_SEGMENTS = ['.tmp', 'po-browse'] as const;

type SnapshotError = { readonly cause: unknown; readonly code?: FileError['code'] };

/** Lowercase `[a-z0-9-]`, at most 48 characters, never empty. */
export function sanitizeSegment(value: string, fallback: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
    .replace(/-$/, '');
  return cleaned || fallback;
}

function stamp(now: Date): string {
  const pad = (value: number, width = 2) => String(value).padStart(width, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`
  );
}

function fileErrorToError(error: FileError): Error & { code: string } {
  return Object.assign(new Error(error.message), { code: error.nativeCode ?? error.code });
}

function isCode(error: SnapshotError, code: FileError['code'], nativeCode: string): boolean {
  return (
    error.code === code || (error.cause instanceof Error && 'code' in error.cause && error.cause.code === nativeCode)
  );
}

function callFs<A>(run: () => Promise<Result<A, FileError>>): Effect.Effect<A, SnapshotError> {
  return Effect.tryPromise({
    try: run,
    catch: (cause): SnapshotError => ({ cause }),
  }).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail({ cause: fileErrorToError(result.error), code: result.error.code }),
    ),
  );
}

function writeFileExclusive(
  fs: FileSystem,
  path: string,
  content: string | Uint8Array,
  context: Context,
): Effect.Effect<void, SnapshotError> {
  return callFs(() => {
    if (!fs.writeFileWithOptions) {
      return Promise.reject(
        Object.assign(new Error('Exclusive file creation unavailable.'), { code: 'not_supported' }),
      );
    }
    return fs.writeFileWithOptions(path, content, { flag: 'wx', mode: 0o600 }, context);
  });
}

// ponytail: Path-based fileInfo (lstat) and canonicalPath (realpath) reject symlinks and containment escapes at check time.
// Rechecking after EEXIST handles concurrent mkdir, not adversarial directory swaps after a check.
// Defending against those requires host openat/O_NOFOLLOW capabilities.
const assertRealDirectory = Effect.fnUntraced(function* (fs: FileSystem, dir: string, context: Context) {
  const info = yield* callFs(() => fs.fileInfo(dir, context));
  if (info.kind === 'symlink' || info.kind !== 'directory')
    return yield* Effect.fail({ cause: new Error(`Refusing to write snapshots through ${dir}.`) });
});

function ensureRealDirectory(fs: FileSystem, dir: string, context: Context) {
  return assertRealDirectory(fs, dir, context).pipe(
    Effect.catchIf(
      (error) => isCode(error, 'not_found', 'ENOENT'),
      () =>
        callFs(() => fs.createDir(dir, { recursive: false, mode: 0o700 }, context)).pipe(
          Effect.catchIf(
            (error) => isCode(error, 'already_exists', 'EEXIST'),
            () => assertRealDirectory(fs, dir, context),
          ),
        ),
    ),
  );
}

function ensureGitignore(fs: FileSystem, paths: Path.Path, dir: string, context: Context) {
  return writeFileExclusive(fs, paths.join(dir, '.gitignore'), '*\n', context).pipe(
    Effect.catchIf(
      (error) => isCode(error, 'already_exists', 'EEXIST'),
      () => Effect.void,
    ),
  );
}

/** Snapshot names in a shared screenshots folder; nothing else there is ever pruned. */
export const SNAPSHOT_PREFIX = 'snapshot-';

const remove = (fs: FileSystem, path: string, context: Context) =>
  callFs(() => fs.remove(path, { recursive: false, force: false }, context)).pipe(
    Effect.catchIf(
      (error) => isCode(error, 'not_found', 'ENOENT'),
      () => Effect.void,
    ),
  );

const prune = Effect.fnUntraced(function* (
  fs: FileSystem,
  paths: Path.Path,
  dir: string,
  context: Context,
  prefix = '',
) {
  const files = (yield* callFs(() => fs.listDir(dir, context)))
    .map((entry) => entry.name)
    .filter((name) => name.endsWith('.png') && !name.startsWith('.') && name.startsWith(prefix))
    .sort();
  yield* Effect.forEach(files.slice(0, -SNAPSHOTS_KEPT), (name) => remove(fs, paths.join(dir, name), context), {
    concurrency: 4,
    discard: true,
  });
});

/**
 * Writes `png` to `.tmp/po-browse/snapshots/<identity>/<stamp>-<host>.png` and
 * returns that path relative to `cwd`, with `/` separators.
 */
export function writeSnapshot(
  fs: FileSystem,
  paths: Path.Path,
  cwd: string,
  identity: string,
  host: string,
  png: Uint8Array,
  now: Date = new Date(),
  context: Context = BACKGROUND_CONTEXT,
): Promise<string> {
  return runAtBoundary(
    Effect.gen(function* () {
      const root = yield* callFs(() => fs.canonicalPath(cwd, context));
      let dir = root;
      for (const segment of [...ROOT_SEGMENTS, 'snapshots', sanitizeSegment(identity, 'browser')]) {
        dir = paths.join(dir, segment);
        yield* ensureRealDirectory(fs, dir, context);
        if (segment === 'po-browse') yield* ensureGitignore(fs, paths, dir, context);
      }
      const real = yield* callFs(() => fs.canonicalPath(dir, context));
      if (!real.startsWith(root + paths.sep))
        return yield* Effect.fail({ cause: new Error('Refusing to write snapshots outside the working directory.') });

      const name = `${stamp(now)}-${sanitizeSegment(host, 'page')}.png`;
      yield* writeAtomic(fs, paths, real, name, png, context);
      yield* prune(fs, paths, real, context);
      return paths.relative(root, paths.join(real, name)).split(paths.sep).join('/');
    }),
  );
}

// A failed exclusive create never owns an existing file. A partial write does own its temp.
const writeAtomic = Effect.fnUntraced(function* (
  fs: FileSystem,
  paths: Path.Path,
  dir: string,
  name: string,
  png: Uint8Array,
  context: Context,
) {
  const temp = paths.join(dir, `.${name}.${crypto.randomUUID()}.tmp`);
  let written = false;
  yield* writeFileExclusive(fs, temp, png, context).pipe(
    Effect.flatMap(() => {
      written = true;
      return callFs(() => fs.renameFile(temp, paths.join(dir, name), context));
    }),
    Effect.catchIf(
      (error) => written || !isCode(error, 'already_exists', 'EEXIST'),
      (error) =>
        remove(fs, temp, context).pipe(
          Effect.mapError((cleanup) => ({
            cause: new AggregateError(
              [error.cause, cleanup.cause],
              'Snapshot save and temporary file cleanup both failed.',
            ),
          })),
          Effect.andThen(Effect.fail(error)),
        ),
    ),
    Effect.uninterruptible,
  );
});

/**
 * Writes `png` to `<screenshots>/snapshot-<stamp>-<host>.png`, keeps the newest
 * `SNAPSHOTS_KEPT` snapshots there (agent screenshots are left alone), and
 * returns the `artifact:screenshots/<name>` path Artifacts and Author both open.
 */
export function writeArtifactSnapshot(
  fs: FileSystem,
  paths: Path.Path,
  screenshotsDir: string,
  host: string,
  png: Uint8Array,
  now: Date = new Date(),
  context: Context = BACKGROUND_CONTEXT,
): Promise<string> {
  const name = `${SNAPSHOT_PREFIX}${stamp(now)}-${sanitizeSegment(host, 'page')}.png`;
  return runAtBoundary(
    Effect.gen(function* () {
      yield* assertRealDirectory(fs, screenshotsDir, context);
      yield* writeAtomic(fs, paths, screenshotsDir, name, png, context);
      yield* prune(fs, paths, screenshotsDir, context, SNAPSHOT_PREFIX);
      return `artifact:screenshots/${name}`;
    }),
  );
}

function artifactDirectory(
  fs: FileSystem,
  paths: Path.Path,
  artifactRoot: string,
  folder: 'screenshots' | 'downloads',
  context: Context = BACKGROUND_CONTEXT,
) {
  return runAtBoundary(
    Effect.gen(function* () {
      const dir = paths.join(yield* callFs(() => fs.canonicalPath(artifactRoot, context)), folder);
      yield* ensureRealDirectory(fs, dir, context);
      return dir;
    }),
  );
}

export const screenshotsDirectory = (
  fs: FileSystem,
  paths: Path.Path,
  artifactRoot: string,
  context: Context = BACKGROUND_CONTEXT,
) => artifactDirectory(fs, paths, artifactRoot, 'screenshots', context);
export const downloadsDirectory = (
  fs: FileSystem,
  paths: Path.Path,
  artifactRoot: string,
  context: Context = BACKGROUND_CONTEXT,
) => artifactDirectory(fs, paths, artifactRoot, 'downloads', context);
