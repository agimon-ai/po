import {
  BACKGROUND_CONTEXT,
  type FileError,
  type FileSystem,
  type Result as FileResult,
} from '@agimon-ai/po-core/platform';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import { getAgentDir as piGetAgentDir } from '@earendil-works/pi-coding-agent';
import { Effect, Result, type Path } from 'effect';

import { GoalHistoryError } from '../../dataTypes/goalErrors';
import type { RepositoryIdentity } from '../../types/history';
import { goalError, goalIo } from '../goalEffects';
import { decodeGoalHistoryDocument, emptyGoalHistoryDocument } from '../history/historyPolicy';

export const getAgentDir = piGetAgentDir;

const PRIVATE_FILE_MODE = 0o600;
const PRIVATE_DIRECTORY_MODE = 0o700;

const unwrapFileResult = Effect.fnUntraced(function* <T>(operation: () => Promise<FileResult<T, FileError>>) {
  const result = yield* goalIo(operation);
  if (!result.ok) return yield* Effect.fail(result.error);
  return result.value;
});

/** Flush and close before publication, then synchronize the parent where supported. */
export const writeAtomic = Effect.fnUntraced(function* (
  path: Path.Path,
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  filePath: string,
  content: string,
) {
  const directory = path.dirname(filePath);
  yield* unwrapFileResult(() =>
    fileSystem.createDir(directory, { mode: PRIVATE_DIRECTORY_MODE, recursive: true }, BACKGROUND_CONTEXT),
  );
  const temporaryPath = filePath + '.' + hostProcess.pid + '.' + crypto.randomUUID() + '.tmp';
  yield* Effect.gen(function* () {
    if (!fileSystem.writeFileWithOptions)
      return yield* Effect.fail(
        new GoalHistoryError({ message: 'Host filesystem does not support exclusive atomic writes.' }),
      );
    const write = fileSystem.writeFileWithOptions.bind(fileSystem);
    yield* unwrapFileResult(() =>
      write(temporaryPath, content, { flag: 'wx', mode: PRIVATE_FILE_MODE }, BACKGROUND_CONTEXT),
    );
    yield* unwrapFileResult(() => fileSystem.flushFile(temporaryPath, BACKGROUND_CONTEXT));
    if (fileSystem.setMode) {
      const setMode = fileSystem.setMode.bind(fileSystem);
      yield* unwrapFileResult(() => setMode(temporaryPath, PRIVATE_FILE_MODE, BACKGROUND_CONTEXT));
    }
    yield* unwrapFileResult(() => fileSystem.renameFile(temporaryPath, filePath, BACKGROUND_CONTEXT));
  }).pipe(
    Effect.onError(() =>
      Effect.promise(() =>
        fileSystem.remove(temporaryPath, { force: true }, BACKGROUND_CONTEXT).then(
          () => undefined,
          () => undefined,
        ),
      ),
    ),
  );
  // Directory handles cannot be opened or synced on all filesystems.
  const synced = yield* goalIo(() => fileSystem.flushDir(directory, BACKGROUND_CONTEXT));
  if (!synced.ok) {
    const code = synced.error.code;
    const nativeCode = synced.error.nativeCode;
    if (
      code === 'not_supported' ||
      code === 'is_directory' ||
      nativeCode === 'EINVAL' ||
      nativeCode === 'ENOTSUP' ||
      nativeCode === 'EOPNOTSUPP' ||
      nativeCode === 'EISDIR' ||
      (hostProcess.platform === 'win32' && nativeCode === 'EPERM')
    )
      return;
    return yield* Effect.fail(synced.error);
  }
});

export const readHistory = Effect.fnUntraced(function* (
  path: Path.Path,
  fileSystem: FileSystem,
  filePath: string,
  corruptDirectory: string,
  identity: RepositoryIdentity,
) {
  const data = yield* goalIo(() => fileSystem.readTextFile(filePath, BACKGROUND_CONTEXT));
  if (!data.ok) {
    if (data.error.code === 'not_found') return emptyGoalHistoryDocument(identity);
    return yield* Effect.fail(data.error);
  }
  const decoded = yield* Effect.result(
    Effect.try({ try: () => decodeGoalHistoryDocument(JSON.parse(data.value), identity), catch: goalError }),
  );
  if (Result.isSuccess(decoded)) return decoded.success;
  yield* unwrapFileResult(() =>
    fileSystem.createDir(corruptDirectory, { mode: PRIVATE_DIRECTORY_MODE, recursive: true }, BACKGROUND_CONTEXT),
  );
  const destination = path.join(
    corruptDirectory,
    path.basename(filePath) + '.' + Date.now() + '.' + crypto.randomUUID() + '.json',
  );
  const moved = yield* goalIo(() => fileSystem.renameFile(filePath, destination, BACKGROUND_CONTEXT));
  if (!moved.ok && moved.error.code !== 'not_found')
    return yield* Effect.fail(
      new GoalHistoryError({
        message: "Goal history at '" + filePath + "' could not be quarantined.",
        cause: moved.error,
      }),
    );
  return yield* Effect.fail(
    new GoalHistoryError({
      message: 'Goal history was quarantined: ' + decoded.failure.message,
      cause: decoded.failure,
    }),
  );
});
