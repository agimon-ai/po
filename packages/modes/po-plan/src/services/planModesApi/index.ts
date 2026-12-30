import { PoConfigConflictError } from '@agimon-ai/po-config';
import type { PoApi, PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { PlanModesError } from '../../dataTypes/planModesErrors';
import { routes } from '../../types/apiRoutes';
import type { PlanModeScope } from '../../types/planModes';
import { planIo, planTry, runPlan, type PlanInvocation } from '../planEffects';
import { modePrograms } from '../planModes';
import type { PlanModes, PlanModesRuntime } from '../planModes/type';

const MAX_JSON_BYTES = 64 * 1024;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

const jsonBody = Effect.fnUntraced(function* (request: Request) {
  if (!request.body) return yield* Effect.fail(new PlanModesError({ message: 'Send a JSON body.', status: 400 }));
  const body = request.body;
  const reader = yield* Effect.acquireRelease(
    planTry(() => body.getReader()),
    (reader) =>
      Effect.sync(() => {
        reader.releaseLock();
        if (!body.locked) void body.cancel().catch(() => undefined);
      }),
  );
  const decoder = new TextDecoder();
  let text = '';
  let size = 0;
  while (true) {
    const chunk = yield* planIo(() => reader.read());
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > MAX_JSON_BYTES)
      return yield* Effect.fail(new PlanModesError({ message: 'The request is too large.', status: 400 }));
    text += decoder.decode(chunk.value, { stream: true });
  }
  text += decoder.decode();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch {
    return yield* Effect.fail(new PlanModesError({ message: 'Send a JSON body.', status: 400 }));
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return yield* Effect.fail(new PlanModesError({ message: 'Send a JSON object.', status: 400 }));
  return parsed as Record<string, unknown>;
}, Effect.scoped);

function text(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== 'string') throw new PlanModesError({ message: `Send ${field} as text.`, status: 400 });
  return value;
}

/** The mount decides the file. A session mount has no Settings page, so it edits nothing. */
function placeOf(context: PoApiContext): { scope: PlanModeScope; workspaceRoot?: string } | undefined {
  if (context.scope === 'host') return { scope: 'host' };
  if (context.scope === 'workspace' && context.workspaceRoot)
    return { scope: 'workspace', workspaceRoot: context.workspaceRoot };
  return undefined;
}

/**
 * Settings > Plan modes over HTTP. Mounted for the host it edits `config.yaml`; mounted for a workspace it
 * edits that workspace's `.po/config.yaml` and reads the host's beneath it. Every write presents the hash
 * the page read and goes through the host-wide `planModes`, so open sessions see it on their next turn.
 */
export function createPlanModesApi(
  planModes: () => PlanModes,
  fileSystem: () => FileSystem | undefined,
  sources: Pick<PlanModesRuntime, 'path' | 'hostConfig' | 'workspaceConfig'>,
  invocation?: PlanInvocation,
): PoApi {
  return {
    basePath: 'plan-modes',
    start(context) {
      const handle = async (request: Request): Promise<Response> => {
        const place = placeOf(context);
        if (!place) return json({ error: 'Plan modes are edited for the host or a workspace.' }, 404);
        const fs = fileSystem();
        if (!fs || !context.homeDirectory)
          return json({ error: "Po can't reach your home directory on this hub." }, 503);
        const runtime: PlanModesRuntime = {
          ...sources,
          fs,
          homeDirectory: context.homeDirectory,
          environment: context.environment ?? {},
          ...(place.workspaceRoot ? { workspaceRoot: place.workspaceRoot } : {}),
        };
        const path = new URL(request.url).pathname;
        if (!path.endsWith(routes.modes.path)) return json({ error: 'Not found.' }, 404);
        try {
          return await runPlan(
            Effect.gen(function* () {
              const modes = modePrograms(planModes());
              if (request.method === routes.modes.method) return json(yield* modes.view(runtime));
              if (request.method === routes.saveMode.method) {
                const body = yield* jsonBody(request);
                const description = body.description;
                if (description !== undefined && typeof description !== 'string')
                  throw new PlanModesError({ message: 'Send description as text.', status: 400 });
                const result = yield* modes.save(runtime, {
                  scope: place.scope,
                  id: text(body, 'id'),
                  definition: {
                    label: text(body, 'label'),
                    ...(description?.trim() ? { description } : {}),
                    brief: text(body, 'brief'),
                  },
                  expectedHash: text(body, 'expectedHash'),
                });
                context.configurationChanged?.();
                return json(result);
              }
              if (request.method === routes.removeMode.method) {
                const body = yield* jsonBody(request);
                const result = yield* modes.remove(runtime, {
                  scope: place.scope,
                  id: text(body, 'id'),
                  expectedHash: text(body, 'expectedHash'),
                });
                context.configurationChanged?.();
                return json(result);
              }
              return json({ error: 'Not found.' }, 404);
            }),
            invocation,
            request.signal,
          );
        } catch (error) {
          if (error instanceof PlanModesError) return json({ error: error.message }, error.status);
          if (error instanceof PoConfigConflictError) {
            // The file moved under the page, often by hand, so the cached list may be stale too: reread it
            // and hand the page the list and hash to show beside the draft it keeps.
            const view = await runPlan(
              modePrograms(planModes())
                .reload(runtime, place.scope)
                .pipe(Effect.catch(() => Effect.succeed(undefined))),
              invocation,
              request.signal,
            );
            return json(
              {
                error: 'The plan modes changed since this page read them.',
                hash: error.hash,
                ...(view ? { view } : {}),
              },
              409,
            );
          }
          return json({ error: error instanceof Error ? error.message : String(error) }, 500);
        }
      };
      return { fetch: handle, close() {} };
    },
  };
}
