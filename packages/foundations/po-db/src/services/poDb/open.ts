import type { DbOpenTarget, PoDbAdapterService } from '@agimon-ai/po-contract/db';
import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { createPoDb } from '.';
import { PO_DB_DIRECTORY_MODE } from '../../constants/db';
import { DbOpenError } from '../../dataTypes/poDbErrors';
import type { CreatePoDbOptions, PoDbHandle } from './type';

/** Creates the owner-only folder of a local SQLite file; hosts without POSIX modes skip the mode. */
function prepareDirectory(fs: FileSystem, directory: string) {
  return Effect.gen(function* () {
    yield* Effect.tryPromise({
      try: async () => getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT)),
      catch: (rejection) => new DbOpenError({ operation: 'createDir', rejection }),
    });
    yield* Effect.tryPromise({
      try: async () => {
        if (fs.setMode !== undefined) getOrThrow(await fs.setMode(directory, PO_DB_DIRECTORY_MODE, BACKGROUND_CONTEXT));
      },
      catch: (rejection) => new DbOpenError({ operation: 'setMode', rejection }),
    });
  });
}

/**
 * Opens `po/db` through the host's database adapter. Only a local SQLite file target prepares a folder (with the
 * file system, when the host binds one); remote targets (Postgres) touch no local disk and need no home directory.
 */
export function openPoDbWithAdapter(
  adapter: PoDbAdapterService,
  target: DbOpenTarget,
  fs: FileSystem | undefined,
  options: Omit<CreatePoDbOptions, 'connection' | 'database'> = {},
): Effect.Effect<PoDbHandle, DbOpenError> {
  return Effect.gen(function* () {
    if (target.kind === 'sqlite-file' && fs !== undefined) yield* prepareDirectory(fs, target.directory);
    const connection = yield* Effect.tryPromise({
      try: () => adapter.open(target, BACKGROUND_CONTEXT),
      catch: (rejection) => new DbOpenError({ operation: 'open', rejection }),
    });
    return createPoDb({ ...options, connection });
  });
}
