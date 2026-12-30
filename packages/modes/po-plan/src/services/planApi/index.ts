import type { PoApi, PoApiContext, PoApiHandler } from '@agimon-ai/po-core/packageApi';
import type { FileSystem, PoGuardedFiles } from '@agimon-ai/po-core/platform';
import { Effect, Result, type Path } from 'effect';
import { Hono } from 'hono';

import { OversizedBody } from '../../dataTypes/planApiErrors';
import { PlanPointerService } from '../../services/planPointer';
import { routes } from '../../types/apiRoutes';
import { API_BASE_PATH, type PlanSaveView } from '../../types/planApi';
import type { PlanPointerPort } from '../../types/planPointer';
import { planDecisionsViewEffect, recordPlanDecisionEffect } from '../planDecisions';
import { planIo, planTry, runPlan, type PlanInvocation, planRefusal } from '../planEffects';
import { overwritePlanFileEffect } from '../planFiles';
import { MAX_PLAN_BYTES, NO_PLAN, PlanRepository, pointerFor } from '../planRepository';

/**
 * This package's HTTP surface: the session's current plan, and the manual save.
 *
 * Each path comes from the route table the browser reads, so a route the page
 * calls and the route this serves cannot be spelled apart. Both are relative
 * to the mount its host gives it, so nothing here repeats where it was mounted. The host is one session's own server, which is what
 * makes the session id available without the page supplying it.
 *
 * Neither route takes a path. A session has exactly one current plan, and the
 * file both routes act on is the one the pointer names, so a page can address
 * the plan and nothing else; there is no traversal question to answer because
 * there is no path to traverse.
 *
 * The save refuses unless the reader proves they were looking at the content
 * that is still on disk. The agent may rewrite the plan while a tab is open,
 * and silently discarding whichever side finished second is the one outcome
 * worth ruling out.
 */

export { MAX_PLAN_BYTES };

const STALE_SAVE = 'The plan changed since it was opened.';
const NOT_A_FILE = 'The plan file is no longer a regular file, so it was not written.';

export interface PlanApiOptions {
  repository?: typeof PlanRepository;
  path: Path.Path;
  /** The session these routes answer for; absent when the host is the hub. */
  sessionId?: string;
  pointers?: PlanPointerPort;
  fileSystem?: FileSystem;
  invocation?: PlanInvocation;
  guardedFiles?: PoGuardedFiles;
}

// A JSON unicode escape may occupy six bytes per source byte. Bound the
// envelope independently from the decoded document and stop on overflow.
const MAX_SAVE_BODY_BYTES = 6 * MAX_PLAN_BYTES + 1024;
const readSave = Effect.fnUntraced(function* (request: Request) {
  if (!request.body) return yield* Effect.fail(planRefusal('Missing save body.'));
  const body = request.body;
  const reader = yield* Effect.acquireRelease(
    planTry(() => body.getReader()),
    (reader, exit) =>
      Effect.sync(() => {
        if (exit._tag === 'Failure') void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
  const decoder = new TextDecoder();
  let size = 0;
  let text = '';
  while (true) {
    const chunk = yield* planIo(() => reader.read());
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_SAVE_BODY_BYTES) return yield* Effect.fail(new OversizedBody());
    text += decoder.decode(chunk.value, { stream: true });
  }
  return yield* planTry((): unknown => JSON.parse(text + decoder.decode()));
}, Effect.scoped);

export function createPlanApi(options: PlanApiOptions): Hono {
  const app = new Hono();
  const pointers = options.pointers ?? new PlanPointerService(options);
  const readOptions = { ...options, pointers };
  app.get(routes.current.path, (context) =>
    (options.repository ?? PlanRepository).current(readOptions, context.req.raw.signal),
  );
  app.put(routes.save.path, (context) =>
    runPlan(
      Effect.gen(function* () {
        const parsed = yield* Effect.result(readSave(context.req.raw));
        if (Result.isFailure(parsed))
          return parsed.failure instanceof OversizedBody
            ? context.json({ error: 'The save body is too large.' }, 413)
            : context.json({ error: 'The save body is not JSON.' }, 400);
        const request = parsed.success;
        if (
          typeof request !== 'object' ||
          request === null ||
          Array.isArray(request) ||
          !('content' in request) ||
          typeof request.content !== 'string' ||
          !('expectedHash' in request) ||
          typeof request.expectedHash !== 'string'
        )
          return context.json({ error: 'A save carries the content to write and the hash it was read at.' }, 400);
        const pointer = yield* pointerFor(readOptions);
        if (!pointer) return context.json({ error: NO_PLAN }, 404);
        if (new TextEncoder().encode(request.content).byteLength > MAX_PLAN_BYTES)
          return context.json({ error: 'The plan is larger than ' + MAX_PLAN_BYTES + ' bytes.' }, 413);
        const saved = yield* overwritePlanFileEffect(
          options.path,
          pointer.path,
          request.content,
          request.expectedHash,
          MAX_PLAN_BYTES,
          options.fileSystem,
          options.guardedFiles ?? (options.invocation ? null : undefined),
        ).pipe(
          Effect.tapError(() => Effect.logWarning('Plan overwrite failed; the write was not retried.')),
          Effect.catch(() => Effect.undefined),
        );
        if (!saved) return context.json({ error: NOT_A_FILE }, 409);
        if (!saved.written) return context.json({ error: STALE_SAVE, hash: saved.hash }, 409);
        return context.json({ hash: saved.hash } satisfies PlanSaveView);
      }),
      options.invocation,
      context.req.raw.signal,
    ),
  );
  app.get(routes.decisions.path, (context) =>
    runPlan(
      Effect.gen(function* () {
        const pointer = yield* pointerFor(readOptions);
        if (!pointer) return context.json({ error: NO_PLAN }, 404);
        const view = yield* Effect.result(
          planDecisionsViewEffect(
            pointer.path,
            options.fileSystem,
            options.guardedFiles ?? (options.invocation ? null : undefined),
          ),
        );
        if (Result.isFailure(view)) return context.json({ error: view.failure.message }, 409);
        return context.json(view.success);
      }),
      options.invocation,
      context.req.raw.signal,
    ),
  );
  // A person's correction is appended, never edited in place; it supersedes the agent's record by id.
  app.post(routes.correctDecision.path, (context) =>
    runPlan(
      Effect.gen(function* () {
        const parsed = yield* Effect.result(readSave(context.req.raw));
        if (Result.isFailure(parsed))
          return parsed.failure instanceof OversizedBody
            ? context.json({ error: 'The decision body is too large.' }, 413)
            : context.json({ error: 'The decision body is not JSON.' }, 400);
        const pointer = yield* pointerFor(readOptions);
        if (!pointer) return context.json({ error: NO_PLAN }, 404);
        const recorded = yield* Effect.result(
          recordPlanDecisionEffect(
            options.path,
            pointer.path,
            parsed.success,
            'person',
            options.fileSystem,
            options.guardedFiles ?? (options.invocation ? null : undefined),
          ),
        );
        if (Result.isFailure(recorded)) return context.json({ error: recorded.failure.message }, 400);
        return context.json(recorded.success);
      }),
      options.invocation,
      context.req.raw.signal,
    ),
  );
  return app;
}

/** The named export a host imports from this package's built entry. */
export function createPlanServerApi(
  path: Path.Path,
  fileSystem?: FileSystem,
  invocation?: PlanInvocation,
  guardedFiles?: PoGuardedFiles,
  repository: PlanRepository = PlanRepository,
): PoApi {
  return {
    basePath: API_BASE_PATH,
    start(context: PoApiContext): PoApiHandler {
      const app = createPlanApi({
        repository,
        path,
        ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
        pointers: new PlanPointerService({
          path,
          env: context.environment ?? {},
          homeDirectory: context.homeDirectory,
          fileSystem,
          invocation,
          guardedFiles,
        }),
        fileSystem,
        invocation,
        guardedFiles,
      });
      return {
        fetch: (request) => app.fetch(request),
        // Nothing outlives a request here; an API that starts a watch or a timer
        // tears it down in this callback.
        close: () => undefined,
      };
    },
  };
}
