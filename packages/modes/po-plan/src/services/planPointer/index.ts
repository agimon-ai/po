import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { nodeGuardedFiles } from '@agimon-ai/po-host-node';
import { Effect, type Path } from 'effect';

import type { PlanPointerRecord } from '../../types/planApi';
import type { PlanPointerPort } from '../../types/planPointer';
import { planTry, runPlan, type PlanInvocation, planRefusal } from '../planEffects';
import { readPlanBytesEffect } from '../planFiles';
import { publishPrivate, removePointer } from '../planFiles/sync';
import { decodePointer, encodePointer, MAX_POINTER_BYTES } from './record';
export interface NodePlanPointerOptions {
  readonly path: Path.Path;
  fileSystem?: FileSystem;
  env?: Record<string, string | undefined>;
  homeDirectory?: string;
  invocation?: PlanInvocation;
  guardedFiles?: PoGuardedFiles;
}
/** Session identity is hashed, never interpreted as a path. Keep the persisted Node key unchanged. */
export class PlanPointerService implements PlanPointerPort {
  private readonly homeDirectory: string;
  constructor(private readonly options: NodePlanPointerOptions) {
    if (options.homeDirectory === undefined) {
      throw new Error('Plan pointers require the host-admitted home directory.');
    }
    this.homeDirectory = options.homeDirectory;
  }
  directory(): string {
    return this.options.path.join(
      piAgentDirectory(this.options.env ?? {}, this.homeDirectory, this.options.path),
      'po-plan',
    );
  }
  pathFor(sessionId: string): string {
    return this.options.path.join(this.directory(), sha256(sessionId).slice(0, 16) + '.json');
  }
  readEffect(sessionId: string) {
    // Missing, malformed or interrupted records mean no current plan.
    return readPlanBytesEffect(
      this.pathFor(sessionId),
      MAX_POINTER_BYTES,
      this.options.fileSystem,
      this.options.guardedFiles ?? (this.options.invocation ? null : undefined),
    ).pipe(
      Effect.flatMap((bytes) => planTry(() => decodePointer(this.options.path, bytes))),
      Effect.catch(() => Effect.undefined),
    );
  }
  read(sessionId: string) {
    return runPlan(this.readEffect(sessionId), this.options.invocation);
  }
  writeEffect(sessionId: string, record: PlanPointerRecord) {
    if (this.options.invocation && !this.options.guardedFiles)
      return Effect.fail(planRefusal('Plan publication requires guarded files.'));
    const guardedFiles = this.options.guardedFiles ?? nodeGuardedFiles;
    const target = this.pathFor(sessionId);
    return planTry(() => encodePointer(record)).pipe(
      Effect.flatMap((content) =>
        Effect.uninterruptible(
          publishPrivate(this.options.path, target, content, true, this.options.fileSystem, guardedFiles),
        ),
      ),
    );
  }
  write(sessionId: string, record: PlanPointerRecord) {
    return runPlan(this.writeEffect(sessionId, record), this.options.invocation);
  }
  clearEffect(sessionId: string) {
    if (this.options.invocation && !this.options.guardedFiles)
      return Effect.fail(planRefusal('Plan deletion requires guarded files.'));
    const guardedFiles = this.options.guardedFiles ?? nodeGuardedFiles;
    return Effect.uninterruptible(
      removePointer(this.options.path, this.pathFor(sessionId), this.options.fileSystem, guardedFiles),
    );
  }
  clear(sessionId: string) {
    return runPlan(this.clearEffect(sessionId), this.options.invocation);
  }
}
