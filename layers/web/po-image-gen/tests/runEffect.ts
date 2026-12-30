import native from 'node:path';

import { PO_FS_CONTRACT, PO_GUARDED_FILES_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { NodeExecutionEnv, nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';

const base = Effect.runSync(Effect.provide(Path.Path, Path.layer));
export const nativePath = Path.make({ ...base, ...native });
export const testFs = new NodeExecutionEnv({ cwd: process.cwd() });
const supportsGuardedFiles = process.platform === 'darwin' || process.platform === 'linux';
export const runEffect = <A, E>(effect: Effect.Effect<A, E, Path.Path>, signal?: AbortSignal) => {
  let provided = Effect.provideService(effect, Path.Path, nativePath);
  provided = Effect.provideService(provided, PO_FS_CONTRACT, testFs);
  if (supportsGuardedFiles) provided = Effect.provideService(provided, PO_GUARDED_FILES_CONTRACT, nodeGuardedFiles);
  return Effect.runPromise(provided, { signal });
};
