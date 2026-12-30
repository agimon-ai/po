import { defineChannel } from '@agimon-ai/po-core/pluginAbi';
import { Effect } from 'effect';

import hostRoot from '../root.server';

/** No frames: observe successful permanent deletions. */
export default defineChannel(
  Effect.map(hostRoot.tag, (root) => ({
    start: () => ({
      payloadFor: () => undefined,
      sessionPermanentlyDeleted: (sessionId: string) => void root.sessionDeleted?.(sessionId),
      workspaceDeleted: (workspaceId: string) => void root.workspaceDeleted?.(workspaceId),
      close: () => undefined,
    }),
  })),
);
