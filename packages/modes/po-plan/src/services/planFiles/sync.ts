import { BACKGROUND_CONTEXT, type FileSystem, type PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { Effect, type Path } from 'effect';

import { planErrorCode, planIo, planRefusal } from '../planEffects';

/** Native and portable views must agree before using descriptor-only operations. */
export const admittedPath = Effect.fnUntraced(function* (
  target: string,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles,
) {
  if (!files) return yield* Effect.fail(planRefusal('Plan access requires guarded files.'));
  const canonical = yield* planIo(() => files.realpath(target));
  if (fileSystem) {
    const admitted = yield* planIo(() => fileSystem.canonicalPath(target, BACKGROUND_CONTEXT));
    if (!admitted.ok || admitted.value !== canonical)
      return yield* Effect.fail(planRefusal('The plan path is not admitted by the session filesystem.'));
  }
  return canonical;
});

/** Exclusive creation and directory durability are absent from the portable filesystem.
 * Callers mask interruption through cleanup and parent sync. The name checks
 * detect concurrent replacement, not a lock against same-user external writers. */
export const publishPrivate = Effect.fnUntraced(function* (
  path: Path.Path,
  target: string,
  content: string,
  replace: boolean,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles,
) {
  const publish = files?.publishPrivate;
  if (!publish) return yield* Effect.fail(planRefusal('Plan publication requires guarded files.'));
  const directory = path.dirname(target);
  if (fileSystem) {
    const admission = yield* planIo(() => fileSystem.canonicalPath(directory, BACKGROUND_CONTEXT));
    if (!admission.ok && admission.error.code !== 'not_found')
      return yield* Effect.fail(planRefusal('The plan directory is unavailable.'));
  }
  const admitDirectory = fileSystem
    ? async (canonical: string) => {
        const admitted = await fileSystem.canonicalPath(directory, BACKGROUND_CONTEXT);
        if (!admitted.ok || admitted.value !== canonical)
          throw planRefusal('The plan path is not admitted by the session filesystem.');
      }
    : undefined;
  yield* planIo(() =>
    publish({
      directory,
      filename: path.basename(target),
      content,
      replace,
      ...(admitDirectory === undefined ? {} : { admitDirectory }),
    }),
  );
});

export const removePointer = Effect.fnUntraced(function* (
  path: Path.Path,
  target: string,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles,
) {
  const remove = files?.removePrivate;
  if (!remove) return yield* Effect.fail(planRefusal('Plan deletion requires guarded files.'));
  const directory = path.dirname(target);
  const parent = yield* admittedPath(directory, fileSystem, files).pipe(
    Effect.catchIf(
      (error) => planErrorCode(error) === 'ENOENT',
      () => Effect.undefined,
    ),
  );
  if (!parent) return;
  yield* planIo(() => remove(parent, path.basename(target)));
});

export const currentFile = Effect.fnUntraced(function* (target: string, files?: PoGuardedFiles) {
  const stat = files?.lstat;
  if (!stat) return yield* Effect.fail(planRefusal('Plan access requires guarded files.'));
  return yield* planIo(() => stat(target));
});
