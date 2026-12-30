import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';

import { createDutyLoop } from './dutyLoop';
import type { ObjectiveBook } from './type';

/** A burst of results costs one look at the reviews. */
const SETTLE = 60_000;

export interface ReviewDutyOptions {
  readonly book: Pick<ObjectiveBook, 'reviews' | 'onChanged'>;
  readonly positions: () => PoPositionsService | undefined;
  readonly onError: (error: unknown) => void;
  readonly now?: () => number;
}

/** Closes each position's day with no assistant running and no model. It never opens a session. */
export function createReviewDuty({ book, positions, onError, now = Date.now }: ReviewDutyOptions) {
  const loop = createDutyLoop({
    onError,
    now,
    pass: async (stopped) => (positions() ? book.reviews.closeDays(stopped) : undefined),
  });
  const stopBook = book.onChanged(() => loop.soon(SETTLE));
  loop.request();
  return {
    request: loop.request,
    idle: loop.idle,
    follow(chart: Pick<PoPositionsService, 'onChanged'>): () => void {
      loop.request();
      return chart.onChanged(() => loop.soon(SETTLE));
    },
    dispose() {
      loop.dispose();
      stopBook();
    },
  };
}
