import { defineContribution, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import root from '../../root.server';

/**
 * Mounts this package's HTTP API at `mcp`, which the folder names.
 *
 * The folder is the declaration: the build reads the base path off it and hands
 * the browser a client bound to the same segment, so the settings panel can no
 * longer spell a workspace mount by hand. The root builds it at the host and
 * workspace levels only.
 */
export default defineContribution(
  Effect.gen(function* () {
    const { hubApi } = yield* root.tag;
    if (!hubApi) return undefined;
    const invocation = yield* PoInvocation;
    return {
      ...hubApi,
      start(context: Parameters<typeof hubApi.start>[0]) {
        const handler = hubApi.start(context);
        return {
          ...handler,
          async fetch(request: Request) {
            const response = await handler.fetch(request);
            // Observe only the settled HTTP status, never MCP settings, credentials, or request data.
            void invocation.runExit(
              Effect.void.pipe(
                Effect.withSpan('po_mcp.management', {
                  attributes: { 'mcp.http_status': response.status },
                }),
              ),
            );
            return response;
          },
        };
      },
    } satisfies typeof hubApi;
  }),
);
