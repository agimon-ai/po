import {
  openGuardedFile,
  type FileSystem,
  type PoGuardedFileHandle,
  type PoGuardedFiles,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect, type Path } from 'effect';

import { planIo, runPlan, planRefusal } from '../planEffects';
import { mutationTurn } from './mutation';
import { admittedPath, currentFile, publishPrivate } from './sync';

const MAX_PLAN_BYTES = 1024 * 1024;
export const writeNewPlanFileEffect = Effect.fnUntraced(function* (
  path: Path.Path,
  directory: string,
  filename: string,
  content: string,
  fileSystem?: FileSystem,
  files: PoGuardedFiles | null = nodeGuardedFiles,
) {
  if (!files) return yield* Effect.fail(planRefusal('Plan publication requires guarded files.'));
  const target = path.join(directory, filename);
  yield* Effect.uninterruptible(publishPrivate(path, target, content, false, fileSystem, files));
  return target;
});
export function writeNewPlanFile(...args: Parameters<typeof writeNewPlanFileEffect>) {
  return runPlan(writeNewPlanFileEffect(...args));
}

/** The extra byte detects growth without ever reading or allocating the whole file. */
const readBounded = Effect.fnUntraced(function* (handle: PoGuardedFileHandle, maxBytes: number) {
  const stats = yield* planIo(() => handle.stat());
  if (!stats.isFile()) return yield* Effect.fail(planRefusal('The plan is not a regular file.'));
  const buffer = new Uint8Array(maxBytes + 1);
  if (stats.size > maxBytes) return buffer;
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesRead } = yield* planIo(() => handle.read(buffer, offset, buffer.length - offset, offset));
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  return buffer.subarray(0, offset);
});

const guarded = (files: PoGuardedFiles, planPath: string, write = false) =>
  Effect.acquireRelease(
    planIo(() => openGuardedFile(files, planPath, { write })),
    (handle) => Effect.promise(() => handle.close()),
  );
export const readPlanBytesEffect = Effect.fnUntraced(function* (
  planPath: string,
  maxBytes: number,
  fileSystem?: FileSystem,
  files: PoGuardedFiles | null = nodeGuardedFiles,
) {
  if (!files) return yield* Effect.fail(planRefusal('Plan access requires guarded files.'));
  if (fileSystem) yield* admittedPath(planPath, fileSystem, files);
  return yield* readBounded(yield* guarded(files, planPath), maxBytes);
}, Effect.scoped);
export function readPlanBytes(...args: Parameters<typeof readPlanBytesEffect>) {
  return runPlan(readPlanBytesEffect(...args));
}
export const readPlanTextEffect = Effect.fnUntraced(function* (
  planPath: string,
  fileSystem?: FileSystem,
  files?: PoGuardedFiles | null,
) {
  const bytes = yield* readPlanBytesEffect(planPath, MAX_PLAN_BYTES, fileSystem, files);
  if (bytes.length > MAX_PLAN_BYTES)
    return yield* Effect.fail(planRefusal('The plan is larger than ' + MAX_PLAN_BYTES + ' bytes.'));
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
});
export function readPlanText(...args: Parameters<typeof readPlanTextEffect>) {
  return runPlan(readPlanTextEffect(...args));
}

/** Compare and write the same open inode. The queue protects cooperating API writers, not external processes. */
export const overwritePlanFileEffect = Effect.fnUntraced(function* (
  _path: Path.Path,
  planPath: string,
  content: string,
  expectedHash: string,
  maxBytes: number,
  fileSystem?: FileSystem,
  files: PoGuardedFiles | null = nodeGuardedFiles,
) {
  if (!files) return yield* Effect.fail(planRefusal('Plan access requires guarded files.'));
  const canonical = yield* admittedPath(planPath, fileSystem, files);
  yield* mutationTurn(canonical);
  const handle = yield* guarded(files, planPath, true);
  if ((yield* planIo(() => files.realpath(planPath))) !== canonical) return undefined;
  const raw = yield* readBounded(handle, maxBytes);
  if (raw.length > maxBytes) return undefined;
  const hash = sha256(raw);
  if (hash !== expectedHash) return { written: false, hash };
  const opened = yield* planIo(() => handle.stat());
  const current = yield* currentFile(planPath, files);
  if (
    !opened.isFile() ||
    opened.nlink !== 1 ||
    !current.isFile() ||
    current.nlink !== 1 ||
    opened.dev !== current.dev ||
    opened.ino !== current.ino ||
    (yield* planIo(() => files.realpath(planPath))) !== canonical
  )
    return undefined;
  // Never release the queue or descriptor halfway through an in-place commit.
  yield* Effect.uninterruptible(
    Effect.andThen(
      planIo(() => handle.writeFile(content, 'utf8')),
      planIo(() => handle.truncate(new TextEncoder().encode(content).byteLength)),
    ),
  );
  return { written: true, hash: sha256(content) };
}, Effect.scoped);
export function overwritePlanFile(...args: Parameters<typeof overwritePlanFileEffect>) {
  return runPlan(overwritePlanFileEffect(...args));
}
