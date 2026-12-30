import type { PoHeadlessHook } from '@agimon-ai/po-core/headless';

import type { CanvasServiceOperations, PoInfiniteCanvasService } from '../canvasService/type';

/** Custom message type for the settle warning about threads still waiting on Po. */
export const CANVAS_ASKED_MESSAGE_TYPE = 'po-infinite-canvas/asked-threads';

/** One board with threads the person asked Po about and Po has not answered. */
export interface CanvasAskedBoard {
  path: string;
  commentIds: string[];
}

export interface CanvasSettleHook {
  readonly hook: PoHeadlessHook<'agent_settled'>;
  /** Boards saved this session that still have `asked` threads, reusing verified revision summaries. */
  askedBoards(signal?: AbortSignal): Promise<CanvasAskedBoard[]>;
  dispose(): void;
}

export type CanvasSettleSource = Pick<PoInfiniteCanvasService, 'read' | 'subscribe'> &
  Partial<Pick<CanvasServiceOperations, 'readRevision' | 'subscribeSummary'>>;
