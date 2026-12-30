import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readBoundedFile,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { Effect, type Path, Semaphore } from 'effect';

import { MAX_SEQUENCE_RECORD_BYTES, SEQUENCE_DIRECTORY, SEQUENCE_PREFIX } from '../../constants/runnerSequence';
import { rethrowRunnerCause, runnerErrorFailure } from '../../models/runnerBoundaryFailure';
import type { RunnerSequenceRecord } from '../../types/runnerSequence';
import type { RunnerEffects } from '../runnerEffects';
import type { IRunnerPaths } from '../runnerPaths/type';

export function isSequenceId(id: string): boolean {
  return id.startsWith(SEQUENCE_PREFIX) && /^sequence-[A-Za-z0-9_-]+$/.test(id);
}

/** One writer owns manifests. Separate stop requests cannot overwrite its progress. */
export function createRunnerSequenceStore(
  effects: Pick<RunnerEffects, 'run'>,
  fs: FileSystem,
  path: Pick<Path.Path, 'join' | 'dirname'>,
  paths: IRunnerPaths,
  sessionId: string,
) {
  const directory = path.join(paths.stateDirectory(sessionId), SEQUENCE_DIRECTORY);
  const transitions = Semaphore.makeUnsafe(1);
  const transition = <T>(f: () => Promise<T>): Promise<T> =>
    effects
      .run(transitions.withPermit(Effect.tryPromise({ try: f, catch: runnerErrorFailure })))
      .catch(rethrowRunnerCause);
  const file = (id: string, cancellation = false) => {
    if (!isSequenceId(id)) throw new Error('Expected a sequence ID returned by Bash.');
    return path.join(directory, `${id}${cancellation ? '.cancel' : ''}.json`);
  };
  const read = async (filePath: string): Promise<unknown> => {
    const info = await fs.fileInfo(filePath, BACKGROUND_CONTEXT);
    if (!info.ok && info.error.code === 'not_found') return undefined;
    if (getOrThrow(info).kind !== 'file') throw new Error('Sequence metadata is not a regular file.');
    return JSON.parse(
      new TextDecoder().decode(await readBoundedFile(fs, filePath, MAX_SEQUENCE_RECORD_BYTES, BACKGROUND_CONTEXT)),
    );
  };
  const get = async (id: string): Promise<RunnerSequenceRecord | undefined> => {
    const value = await read(file(id));
    if (value === undefined) return undefined;
    if (
      typeof value !== 'object' ||
      value === null ||
      !('id' in value) ||
      value.id !== id ||
      !('sessionId' in value) ||
      value.sessionId !== sessionId ||
      !('stages' in value) ||
      !Array.isArray(value.stages) ||
      !('state' in value) ||
      (value.state !== 'running' && value.state !== 'completed')
    )
      throw new Error('Invalid or foreign sequence metadata.');
    return value as RunnerSequenceRecord;
  };
  return {
    get,
    async list(all = false): Promise<RunnerSequenceRecord[]> {
      const listed = await fs.listDir(directory, BACKGROUND_CONTEXT);
      if (!listed.ok && listed.error.code === 'not_found') return [];
      const records: RunnerSequenceRecord[] = [];
      for (const entry of getOrThrow(listed)) {
        if (entry.kind !== 'file' || !entry.name.endsWith('.json') || entry.name.endsWith('.cancel.json')) continue;
        const id = entry.name.slice(0, -5);
        if (!isSequenceId(id)) continue;
        const record = await get(id);
        if (record && (all || record.state === 'running')) records.push(record);
      }
      return records;
    },
    save(record: RunnerSequenceRecord): Promise<void> {
      if (record.sessionId !== sessionId) throw new Error('Sequence belongs to another session.');
      const target = file(record.id);
      const snapshot = JSON.stringify(record);
      return transition(async () => {
        const current = await get(record.id);
        if (current?.state === 'completed') return;
        await writeFileAtomic(fs, target, snapshot, BACKGROUND_CONTEXT, path);
      });
    },
    acknowledgeNotification(id: string): Promise<void> {
      return transition(async () => {
        const current = await get(id);
        if (current?.state !== 'completed' || !current.notificationPending) return;
        await writeFileAtomic(
          fs,
          file(id),
          JSON.stringify({ ...current, notificationPending: false }),
          BACKGROUND_CONTEXT,
          path,
        );
      });
    },
    requestStop(id: string, reason?: string): Promise<{ id: string; requested: true }> {
      return transition(async () => {
        const record = await get(id);
        if (!record) throw new Error(`No sequence with id ${id} in this session.`);
        if (record.state !== 'running') throw new Error(`Sequence ${id} is already completed.`);
        if ((await read(file(id, true))) === undefined)
          await writeFileAtomic(
            fs,
            file(id, true),
            JSON.stringify({ id, sessionId, reason }),
            BACKGROUND_CONTEXT,
            path,
          );
        return { id, requested: true };
      });
    },
    async stopRequested(id: string): Promise<boolean> {
      const request = await read(file(id, true));
      if (request === undefined) return false;
      if (
        typeof request !== 'object' ||
        request === null ||
        !('id' in request) ||
        request.id !== id ||
        !('sessionId' in request) ||
        request.sessionId !== sessionId
      )
        throw new Error('Invalid sequence stop request.');
      return true;
    },
  };
}

export type RunnerSequenceStore = ReturnType<typeof createRunnerSequenceStore>;
