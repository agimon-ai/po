import type { ReviewView } from '@agimon-ai/po-core/native';
import { useSyncExternalStore } from 'react';

import { review } from './reviewStore.native';

const subscribe = (listener: () => void) => {
  const subscription = review.store.subscribe(listener);
  return () => subscription.unsubscribe();
};

/** The session's latest merged review view; records are immutable, so identity is a stable snapshot. */
export function useReviewView(sessionId: string | null): ReviewView | undefined {
  return useSyncExternalStore(
    subscribe,
    () => review.select(review.store.state, sessionId).view,
    () => review.select(review.store.state, sessionId).view,
  );
}
