import type { PoApi } from '@agimon-ai/po-core/packageApi';
import { Schema } from 'effect';

import { ScaffoldSetChangedError } from '../../dataTypes/ScaffoldSetChangedError';
import {
  scaffoldSetBaselineSchema,
  scaffoldSetScopeSchema,
  scaffoldSetToggleSchema,
} from '../../schemas/scaffoldInputs';
import { routes, type ScaffoldRemovalPayload, type ScaffoldSetsPayload } from '../../types/apiRoutes';
import type { ScaffoldSetScope } from '../../types/scaffold';
import type { ScaffoldSettingsMount } from './type';

export const SCAFFOLD_API_BASE_PATH = 'scaffolds';

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function parseJson(text: string | null): unknown {
  try {
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The API behind the Templates settings pages: list every set, turn one on or
 * off for agents, and prepare then remove one saved at this mount's scope. A host mount
 * changes host sets and settings, and the caller's own where they have a level;
 * a workspace mount changes that repository's.
 */
export function createScaffoldSettingsApi(mount: ScaffoldSettingsMount): PoApi {
  return {
    basePath: SCAFFOLD_API_BASE_PATH,
    start(context) {
      let closed = false;
      const handle = async (request: Request): Promise<Response> => {
        // Resolved per request, so a mount whose filesystem arrives late still answers, for this caller.
        const { library, scope, host } = mount(context, request);
        // A host page also reaches the caller's own level; a repository page only its own.
        const offered = (requested: ScaffoldSetScope | undefined): ScaffoldSetScope | undefined =>
          requested === undefined || requested === scope || (scope === 'host' && requested === 'personal')
            ? (requested ?? scope)
            : undefined;
        const payload = async (signal: AbortSignal) => {
          const scopes = await library.scopes(signal);
          const body: ScaffoldSetsPayload = {
            scope,
            ...(scopes.includes('host') ? { host } : {}),
            ...(scope === 'host' && scopes.includes('personal') ? { personal: true } : {}),
            sets: await library.list(signal),
          };
          return Response.json(body);
        };
        const { pathname, searchParams } = new URL(request.url);
        if (pathname === routes.listSets.path && request.method === routes.listSets.method)
          return payload(request.signal);
        if (pathname === routes.setEnabled.path && request.method === routes.setEnabled.method) {
          const body = Schema.decodeUnknownResult(scaffoldSetToggleSchema, { onExcessProperty: 'error' })(
            await request.json().catch(() => undefined),
          );
          const at = body._tag === 'Success' ? offered(body.success.scope) : undefined;
          if (body._tag === 'Failure' || !at)
            return Response.json({ error: 'Expected { id, enabled, scope? }.' }, { status: 400 });
          await library.setEnabled({ scope: at, id: body.success.id, enabled: body.success.enabled }, request.signal);
          return payload(request.signal);
        }
        const removal =
          pathname === routes.prepareRemove.path && request.method === routes.prepareRemove.method
            ? 'prepare'
            : pathname === routes.removeSet.path && request.method === routes.removeSet.method
              ? 'remove'
              : undefined;
        if (removal) {
          const id = searchParams.get('id');
          const requested = Schema.decodeUnknownResult(Schema.optional(scaffoldSetScopeSchema))(
            searchParams.get('scope') ?? undefined,
          );
          const at = requested._tag === 'Success' ? offered(requested.success) : undefined;
          if (!id || !at) return Response.json({ error: 'Expected an id and an optional scope.' }, { status: 400 });
          if (removal === 'prepare') {
            const prepared = await library.prepareRemove({ scope: at, id }, request.signal);
            const { outcome, activeAfter, files, baseline, templateOutcomes } = prepared;
            return Response.json({
              outcome,
              activeAfter,
              files,
              baseline,
              ...(templateOutcomes ? { templateOutcomes } : {}),
            } satisfies ScaffoldRemovalPayload);
          }
          // The person confirmed one outcome; the remove carries its snapshot and is refused if the set moved on.
          const baseline = Schema.decodeUnknownResult(scaffoldSetBaselineSchema, { onExcessProperty: 'error' })(
            parseJson(searchParams.get('baseline')),
          );
          if (baseline._tag === 'Failure')
            return Response.json({ error: 'Expected the baseline the removal was prepared with.' }, { status: 400 });
          await library.remove({ scope: at, id, baseline: baseline.success }, request.signal);
          return payload(request.signal);
        }
        return Response.json({ error: 'Not found.' }, { status: 404 });
      };
      return {
        async fetch(request) {
          if (closed) throw new Error('The scaffolds API is closed.');
          try {
            return await handle(request);
          } catch (error) {
            request.signal.throwIfAborted();
            // A refused change (unknown set, bad id, unreadable settings) is the caller's to read, not a crash.
            // `changed` tells the page to show the fresh outcome and ask again, rather than only report a failure.
            const changed = error instanceof ScaffoldSetChangedError ? { changed: true } : {};
            return Response.json({ error: message(error), ...changed }, { status: 409 });
          }
        },
        close() {
          closed = true;
        },
      };
    },
  };
}
