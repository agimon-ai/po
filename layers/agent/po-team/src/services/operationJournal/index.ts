import { createSerialRunner, getOrThrow, writeFileAtomic } from '@agimon-ai/po-core/platform';

import { PoTeamExpectedError } from '../../dataTypes/teamErrors';
import type { DiscoveryIo } from '../agentProjectRoot';
import { sessionScopeDir, type SessionScope, type TempRootOptions } from '../sessionPaths';
import { webSha256Hex } from '../sha256Hex';

/** The session files the journal is written to. */
export type OperationJournalFiles = Pick<
  DiscoveryIo,
  'path' | 'fs' | 'context' | 'sha256Hex' | 'environment' | 'homeDirectory' | 'temporaryDirectory'
>;

// ponytail: one operation id starts once per process. A scope belongs to one parent process (one Durable Object on
// the edge); add an exclusive create to the FileSystem contract if scopes are ever shared.
const starts = createSerialRunner();

interface OperationRecord<TResult> {
  version: 1;
  operationId: string;
  argumentHash: string;
  runIds: string[];
  state: 'pending' | 'completed';
  createdAt: number;
  result?: TResult;
}

export type OperationStart<TResult> =
  | { kind: 'new'; record: OperationRecord<TResult> }
  | { kind: 'replay'; record: OperationRecord<TResult> };

function tempRootOptions(files: OperationJournalFiles): TempRootOptions {
  if (!files.temporaryDirectory) {
    throw new Error('Operation journal requires an admitted temporary directory.');
  }
  return {
    temporaryDirectory: files.temporaryDirectory,
    env: files.environment,
    homedir: () => files.homeDirectory,
  };
}

async function journalPath(files: OperationJournalFiles, scope: SessionScope, operationId: string) {
  const safeId = await (files.sha256Hex ?? webSha256Hex)(operationId);
  const directory = getOrThrow(
    await files.fs.joinPath([sessionScopeDir(files.path, scope, tempRootOptions(files)), 'operations'], files.context),
  );
  const file = getOrThrow(await files.fs.joinPath([directory, `${safeId}.json`], files.context));
  return { directory, file };
}

async function readRecord<TResult>(files: OperationJournalFiles, file: string): Promise<OperationRecord<TResult>> {
  return JSON.parse(getOrThrow(await files.fs.readTextFile(file, files.context))) as OperationRecord<TResult>;
}

/** Persist replay identity and run ids before any side effect is started. */
export async function startOperation<TResult>(
  files: OperationJournalFiles,
  scope: SessionScope,
  operationId: string,
  args: unknown,
  runIds: string[],
): Promise<OperationStart<TResult>> {
  // Queue before hashing so asynchronous digest completion cannot reorder competing starts.
  const tempRoot = tempRootOptions(files);
  return starts.forKey(JSON.stringify([sessionScopeDir(files.path, scope, tempRoot), operationId]))(async () => {
    const argumentHash = await (files.sha256Hex ?? webSha256Hex)(JSON.stringify(args));
    const { directory, file } = await journalPath(files, scope, operationId);
    if (getOrThrow(await files.fs.exists(file, files.context))) {
      const existing = await readRecord<TResult>(files, file);
      if (existing.argumentHash !== argumentHash) {
        throw new PoTeamExpectedError({
          code: 'operation_conflict',
          detail: `Operation '${operationId}' was already used with different arguments.`,
          retryable: false,
          recovery: 'Submit the operation as a new tool call.',
        });
      }
      return { kind: 'replay', record: existing };
    }
    getOrThrow(await files.fs.createDir(directory, { recursive: true }, files.context));
    const record: OperationRecord<TResult> = {
      version: 1,
      operationId,
      argumentHash,
      runIds,
      state: 'pending',
      createdAt: Date.now(),
    };
    getOrThrow(await files.fs.writeFile(file, JSON.stringify(record), files.context));
    if (files.fs.setMode) {
      getOrThrow(await files.fs.setMode(file, 0o600, files.context));
    }
    return { kind: 'new', record };
  });
}

export async function completeOperation<TResult>(
  files: OperationJournalFiles,
  scope: SessionScope,
  operationId: string,
  record: OperationRecord<TResult>,
  result: TResult,
): Promise<void> {
  await writeFileAtomic(
    files.fs,
    (await journalPath(files, scope, operationId)).file,
    JSON.stringify({ ...record, state: 'completed', result }),
    files.context,
    files.path,
  );
}
