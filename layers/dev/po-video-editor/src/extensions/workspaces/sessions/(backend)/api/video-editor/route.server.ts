import { defineRoute, PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import { createVideoEditorApi } from '../../../../../../services/videoEditorApi';
import { PO_VIDEO_EDITOR_CONTRACT } from '../../../../../../services/videoEditorService/contract';

export default defineRoute(
  Effect.gen(function* () {
    const editor = yield* PO_VIDEO_EDITOR_CONTRACT;
    const invocation = yield* PoInvocation;
    const api = createVideoEditorApi(editor);
    return {
      ...api,
      start(context: Parameters<typeof api.start>[0]) {
        const handler = api.start(context);
        return {
          ...handler,
          async fetch(request: Request) {
            let status: number | undefined;
            try {
              const response = await handler.fetch(request);
              status = response.status;
              return response;
            } finally {
              // The response or rejection is already settled. Trace only its class, never paths or render data.
              await invocation
                .runExit(
                  Effect.void.pipe(
                    Effect.withSpan('po_video_editor.request', {
                      attributes: {
                        'video_editor.outcome': status ?? (request.signal.aborted ? 'cancelled' : 'failed'),
                      },
                    }),
                  ),
                )
                .catch(() => undefined);
            }
          },
        };
      },
    } satisfies typeof api;
  }),
);
