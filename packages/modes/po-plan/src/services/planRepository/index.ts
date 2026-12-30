import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Effect, Result } from 'effect';

import type { PlanDetailView } from '../../types/planApi';
import type { PlanPointerPort } from '../../types/planPointer';
import { planIo, runPlan, type PlanInvocation } from '../planEffects';
import { readPlanBytesEffect } from '../planFiles';
import { PlanPointerService } from '../planPointer';

export interface ReadOptions {
  sessionId?: string;
  pointers: Pick<PlanPointerPort, 'read'>;
  fileSystem?: FileSystem;
  guardedFiles?: PoGuardedFiles;
  invocation?: PlanInvocation;
}

/** Past this, the plan is reported rather than carried. */
export const MAX_PLAN_BYTES = 1024 * 1024;

export const NO_PLAN = 'This session has not written a plan yet.';
const readPlan = Effect.fnUntraced(function* (planPath: string, options: ReadOptions) {
  const result = yield* Effect.result(
    readPlanBytesEffect(
      planPath,
      MAX_PLAN_BYTES,
      options.fileSystem,
      options.guardedFiles ?? (options.invocation ? null : undefined),
    ),
  );
  if (Result.isFailure(result))
    return { content: '', hash: '', unavailable: true, reason: 'the plan file no longer exists' };
  const raw = result.success;
  if (raw.byteLength > MAX_PLAN_BYTES)
    return { content: '', hash: '', unavailable: true, reason: 'the plan is larger than ' + MAX_PLAN_BYTES + ' bytes' };
  const content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(raw);
  return { content, hash: sha256(raw), unavailable: false };
});

export function pointerFor({ sessionId: id, pointers }: ReadOptions) {
  if (id === undefined) return Effect.undefined;
  return pointers instanceof PlanPointerService
    ? pointers.readEffect(id)
    : planIo(() => Promise.resolve(pointers.read(id)));
}

// The workspace retains no session pointers, file grants or document contents.
export interface PlanRepository {
  current(options: ReadOptions, signal: AbortSignal): Promise<Response>;
}
export const PlanRepository: PlanRepository = Object.freeze({
  current(options: ReadOptions, signal: AbortSignal): Promise<Response> {
    return runPlan(
      Effect.gen(function* () {
        const pointer = yield* pointerFor(options);
        if (!pointer) return Response.json({ error: NO_PLAN }, { status: 404 });
        const view: PlanDetailView = {
          path: pointer.path,
          title: pointer.title,
          writtenAt: pointer.writtenAt,
          ...(pointer.planId === undefined ? {} : { planId: pointer.planId }),
          ...(yield* readPlan(pointer.path, options)),
        };
        return Response.json(view);
      }),
      options.invocation,
      signal,
    );
  },
});
