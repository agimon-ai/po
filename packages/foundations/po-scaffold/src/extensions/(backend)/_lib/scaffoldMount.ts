import { poApiCallerFrom, poSessionStarterFrom, type PoApi } from '@agimon-ai/po-core/packageApi';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { PO_FS_CONTRACT, type PoServerHostService, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { type Path, Cause, type Context, Effect, Exit, Logger, Result } from 'effect';

import { scaffoldLibraryFor } from '../../../services/scaffoldMount';
import { createScaffoldSettingsApi } from '../../../services/scaffoldSettingsApi';
import type { ScaffoldSetScope } from '../../../types/scaffold';

/**
 * The Settings API for one mount. A host mount changes host sets and settings,
 * and the caller's own where the host gives them a level; a workspace mount
 * changes its repository's `.po/scaffolds`.
 */
export function scaffoldSettingsApiFor(
  plugin: { readonly path: Path.Path; readonly host: PoServerHostService; readonly scope: PoServerScopeService },
  scope: ScaffoldSetScope,
  invocation: Context.Service.Shape<typeof PoInvocation>,
): PoApi {
  const api = createScaffoldSettingsApi((context, request) => {
    // Read per request: the level's files may be rebound while the API stays mounted.
    const fs = plugin.scope.resolve(PO_FS_CONTRACT);
    if (!fs) throw new Error('The scaffolds API has no filesystem at this mount.');
    // Only the verified caller the host stamped, never anything the request body says.
    const person = poSessionStarterFrom(poApiCallerFrom(request.headers));
    if (scope === 'host')
      return { ...scaffoldLibraryFor({ ...plugin, invocation }, fs, person ? { person } : {}), scope };
    const workspaceRoot = context.workspaceRoot ?? plugin.host.context.workspaceRoot;
    if (!workspaceRoot) throw new Error('The scaffolds workspace API needs a repository root.');
    return {
      ...scaffoldLibraryFor({ ...plugin, invocation }, fs, { workspaceRoot, ...(person ? { person } : {}) }),
      scope,
    };
  });
  return {
    ...api,
    start(context) {
      const handler = api.start(context);
      return {
        ...handler,
        async fetch(request, admittedMember) {
          const exit = await invocation.runExit(
            Effect.tryPromise({
              try: () => Promise.resolve(handler.fetch(request, admittedMember)),
              catch: (error) => ({ error }),
            }).pipe(
              Effect.tap(() =>
                Effect.logDebug('po_scaffold.request_finished').pipe(
                  Effect.updateService(
                    Logger.CurrentLoggers,
                    (loggers) => new Set([...loggers].filter((logger) => logger !== Logger.defaultLogger)),
                  ),
                  // A failed diagnostic must not fail the settled request or log back into the failed exporter.
                  Effect.catchCause(() => Effect.void),
                ),
              ),
            ),
            { signal: request.signal },
          );
          if (Exit.isSuccess(exit)) return exit.value;
          const failure = Cause.findError(exit.cause);
          if (Result.isSuccess(failure)) {
            const { error } = failure.success;
            throw error instanceof Error ? error : new Error('Request could not complete.', { cause: error });
          }
          request.signal.throwIfAborted();
          throw new Error('Request could not complete.');
        },
      };
    },
  };
}
