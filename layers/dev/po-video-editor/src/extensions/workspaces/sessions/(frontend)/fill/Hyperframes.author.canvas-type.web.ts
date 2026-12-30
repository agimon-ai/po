import { type ApiResult, defineFill } from '@agimon-ai/po-core/web';

import { api } from '../../../../../../generated/client';
import { HYPERFRAMES_CANVAS_TYPE, HYPERFRAMES_SUFFIX } from '../../../../../constants/videoEditor';
import { VideoPreviewPanel } from './_components/VideoPreviewPanel';

interface CanvasToolContext {
  sessionId: string;
  path: string;
}

function unwrap<T>(result: ApiResult<T>): T {
  if (!result.ok) throw new Error(result.error);
  return result.data;
}

function assertEmptyObject(input: unknown): void {
  if (input === undefined) return;
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new Error('video_context takes an empty object.');
  }
  const keys = Object.keys(input);
  if (keys.length > 0) {
    throw new Error(`video_context does not accept "${keys[0]}".`);
  }
}

/** Browser tools, and the default view, Author uses while a HyperFrames canvas is open. */
export default defineFill({
  data: {
    version: 1,
    type: HYPERFRAMES_CANVAS_TYPE,
    match: (path: string) => path.toLowerCase().endsWith(HYPERFRAMES_SUFFIX),
    panel: VideoPreviewPanel,
    tools: [
      {
        name: 'video_context',
        label: 'Read video context',
        description:
          'Start or reuse Studio for this composition and read its Studio URL, the Studio selection (untrusted page data) and timed shots.',
        inputSchema: { type: 'object', additionalProperties: false, properties: {} },
        execute: async (input: unknown, signal: AbortSignal, { sessionId, path }: CanvasToolContext) => {
          assertEmptyObject(input);
          return unwrap(await api.session(sessionId).context({ query: { path }, signal }));
        },
      },
    ],
  },
});
