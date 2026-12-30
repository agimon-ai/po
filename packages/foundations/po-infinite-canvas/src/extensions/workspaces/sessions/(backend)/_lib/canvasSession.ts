import { Context } from 'effect';

import type { PoInfiniteCanvasService } from '../../../../../services/canvasService/type';
import type { createCanvasApi } from '../api/infinite-canvas/_lib/canvasApi';

export interface CanvasSessionId {
  readonly _poInfiniteCanvasSession: true;
}

/** The session's canvas service and API; absent when the session has no working directory or file system. */
export interface CanvasSession {
  readonly service: PoInfiniteCanvasService | undefined;
  readonly api: ReturnType<typeof createCanvasApi> | undefined;
}

/** The session's canvas, private to this package's routed files. */
export const CanvasSession = Context.Service<CanvasSessionId, CanvasSession>(
  '@agimon-ai/po-infinite-canvas/session-canvas',
);

const UNAVAILABLE = 'Infinite canvas needs the session working directory and file system.';

/** Published when the session cannot host boards, so readers get a clear error instead of a missing service. */
export function unavailableCanvasService(): PoInfiniteCanvasService {
  const reject = () => Promise.reject(new Error(UNAVAILABLE));
  return {
    workspaceBoards: reject,
    read: reject,
    create: reject,
    newBoard: reject,
    write: reject,
    previews: reject,
    exportImage: reject,
    subscribe: () => () => undefined,
  };
}

export const CANVAS_UNAVAILABLE_MESSAGE = UNAVAILABLE;
