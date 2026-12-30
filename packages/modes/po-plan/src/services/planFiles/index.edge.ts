import {
  BACKGROUND_CONTEXT,
  FileTooLargeError,
  getOrThrow,
  pathExists,
  readBoundedFile,
  writeFileAtomic,
  type FileSystem,
  type PoGuardedFiles,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, type Path } from 'effect';

import { planCause, planIo, planRefusal, runPlan } from '../planEffects';
import { mutationTurn } from './mutation';
const MAX_PLAN_BYTES = 1024 * 1024;
const storage = (fs?: FileSystem) =>
  fs ? Effect.succeed(fs) : Effect.fail(planRefusal('Plan files require the session filesystem.'));
const publish = (path: Path.Path, fs: FileSystem, file: string, content: string) =>
  Effect.uninterruptible(planIo(() => writeFileAtomic(fs, file, content, BACKGROUND_CONTEXT, path)));
export const writeNewPlanFileEffect = Effect.fnUntraced(function* (
  path: Path.Path,
  directory: string,
  filename: string,
  content: string,
  fileSystem?: FileSystem,
  _files?: PoGuardedFiles | null,
) {
  const fs = yield* storage(fileSystem);
  const planPath = path.join(directory, filename);
  if (new TextEncoder().encode(content).byteLength > MAX_PLAN_BYTES)
    return yield* Effect.fail(planRefusal('The plan is larger than ' + MAX_PLAN_BYTES + ' bytes.'));
  yield* mutationTurn(planPath);
  if (yield* planIo(() => pathExists(fs, planPath, BACKGROUND_CONTEXT)))
    return yield* Effect.fail(planRefusal('The plan file already exists.'));
  yield* publish(path, fs, planPath, content);
  return planPath;
}, Effect.scoped);
export function writeNewPlanFile(...args: Parameters<typeof writeNewPlanFileEffect>) {
  return runPlan(writeNewPlanFileEffect(...args));
}
export const readPlanBytesEffect = Effect.fnUntraced(function* (
  planPath: string,
  maxBytes: number,
  fileSystem?: FileSystem,
  _files?: PoGuardedFiles | null,
) {
  const fs = yield* storage(fileSystem);
  return yield* planIo(() => readBoundedFile(fs, planPath, maxBytes, BACKGROUND_CONTEXT)).pipe(
    Effect.catchIf(
      (error) => planCause(error) instanceof FileTooLargeError,
      () => Effect.succeed(new Uint8Array(maxBytes + 1)),
    ),
  );
});
export function readPlanBytes(...args: Parameters<typeof readPlanBytesEffect>) {
  return runPlan(readPlanBytesEffect(...args));
}
export const readPlanTextEffect = Effect.fnUntraced(function* (
  planPath: string,
  fileSystem?: FileSystem,
  _files?: PoGuardedFiles | null,
) {
  const fs = yield* storage(fileSystem);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(
    yield* planIo(() => readBoundedFile(fs, planPath, MAX_PLAN_BYTES, BACKGROUND_CONTEXT)),
  );
});
export function readPlanText(...args: Parameters<typeof readPlanTextEffect>) {
  return runPlan(readPlanTextEffect(...args));
}
export const overwritePlanFileEffect = Effect.fnUntraced(function* (
  path: Path.Path,
  planPath: string,
  content: string,
  expectedHash: string,
  maxBytes: number,
  fileSystem?: FileSystem,
  _files?: PoGuardedFiles | null,
) {
  const fs = yield* storage(fileSystem);
  if (new TextEncoder().encode(content).byteLength > maxBytes)
    return yield* Effect.fail(planRefusal('The plan is larger than ' + maxBytes + ' bytes.'));
  yield* mutationTurn(planPath);
  const info = yield* planIo(async () => getOrThrow(await fs.fileInfo(planPath, BACKGROUND_CONTEXT)));
  if (info.kind !== 'file') return undefined;
  const raw = yield* readPlanBytesEffect(planPath, maxBytes, fs);
  if (raw.length > maxBytes) return undefined;
  const hash = sha256(raw);
  if (hash !== expectedHash) return { written: false, hash };
  yield* publish(path, fs, planPath, content);
  return { written: true, hash: sha256(content) };
}, Effect.scoped);
export function overwritePlanFile(...args: Parameters<typeof overwritePlanFileEffect>) {
  return runPlan(overwritePlanFileEffect(...args));
}
