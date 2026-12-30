import {
  BACKGROUND_CONTEXT,
  removePath,
  writeFileAtomic,
  type FileSystem,
  type PoGuardedFiles,
} from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, type Path } from 'effect';

import type { PlanPointerRecord } from '../../types/planApi';
import type { PlanPointerPort } from '../../types/planPointer';
import { planIo, planTry, runPlan, type PlanInvocation } from '../planEffects';
import { readPlanBytesEffect } from '../planFiles';
import { decodePointer, encodePointer, MAX_POINTER_BYTES } from './record';
export interface NodePlanPointerOptions {
  readonly path: Path.Path;
  fileSystem?: FileSystem;
  env?: Record<string, string | undefined>;
  homeDirectory?: string;
  invocation?: PlanInvocation;
  guardedFiles?: PoGuardedFiles;
}
/** Session identity is hashed, never interpreted as a path. Keep the persisted Edge key unchanged. */
export class PlanPointerService implements PlanPointerPort {
  private readonly fileSystem: FileSystem;
  constructor(private readonly options: NodePlanPointerOptions) {
    if (!options.fileSystem) throw new Error('Plan pointers require the session filesystem.');
    this.fileSystem = options.fileSystem;
  }
  directory(): string {
    return '/.po/plan';
  }
  pathFor(sessionId: string): string {
    return this.options.path.join(this.directory(), sha256(sessionId) + '.json');
  }
  readEffect(sessionId: string) {
    // Missing, malformed or interrupted records mean no current plan.
    return readPlanBytesEffect(
      this.pathFor(sessionId),
      MAX_POINTER_BYTES,
      this.options.fileSystem,
      this.options.guardedFiles,
    ).pipe(
      Effect.flatMap((bytes) => planTry(() => decodePointer(this.options.path, bytes))),
      Effect.catch(() => Effect.undefined),
    );
  }
  read(sessionId: string) {
    return runPlan(this.readEffect(sessionId), this.options.invocation);
  }
  writeEffect(sessionId: string, record: PlanPointerRecord) {
    const target = this.pathFor(sessionId);
    return planTry(() => encodePointer(record)).pipe(
      Effect.flatMap((content) =>
        Effect.uninterruptible(
          planIo(() => writeFileAtomic(this.fileSystem, target, content, BACKGROUND_CONTEXT, this.options.path)),
        ),
      ),
    );
  }
  write(sessionId: string, record: PlanPointerRecord) {
    return runPlan(this.writeEffect(sessionId, record), this.options.invocation);
  }
  clearEffect(sessionId: string) {
    return Effect.uninterruptible(
      planIo(() => removePath(this.fileSystem, this.pathFor(sessionId), BACKGROUND_CONTEXT)),
    );
  }
  clear(sessionId: string) {
    return runPlan(this.clearEffect(sessionId), this.options.invocation);
  }
}
