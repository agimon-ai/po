import { PO_SERVER_SCOPE_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';

import { SESSION_IMAGE_ARTIFACTS_CONTRACT } from '../../../../../schemas/contracts';
import { createStoredImageTool } from '../../../../../services/storedImageTool';
import { createStoredImageApi } from '../api/images/_lib/storedImageApi';

export const sessionImages = Effect.fnUntraced(function* (sessionId: string, signal: AbortSignal) {
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const storage = () => scope.resolve(SESSION_IMAGE_ARTIFACTS_CONTRACT);
  return {
    tool: createStoredImageTool(sessionId, signal, storage),
    api: createStoredImageApi(sessionId, signal, storage),
  };
});
