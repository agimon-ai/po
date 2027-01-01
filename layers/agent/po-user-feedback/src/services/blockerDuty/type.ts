import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import type { BlockerStore } from '../blockerStore/type';

export type BlockerChart = Pick<PoPositionsService, 'list' | 'route' | 'registerInboxSource' | 'onChanged'>;

export interface BlockerDutyOptions {
  readonly store: Pick<BlockerStore, 'open' | 'asked' | 'send'>;
  /** Called after someone new was asked, so cards and lists can be read again. */
  readonly onSent?: (blockerId: string) => void;
  readonly onDeadline?: () => void;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/** Keeps every open blocker in front of someone who can decide it, with no assistant running. */
export interface BlockerDuty {
  /** Checks again now, after a blocker was raised, changed or finished. */
  request(): void;
  /** Settles once no check is running. */
  idle(): Promise<void>;
  /** Follows one chart until the returned function is called. Without a chart, position blockers wait unsent. */
  follow(chart: BlockerChart): () => void;
  dispose(): void;
}
